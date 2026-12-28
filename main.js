const { app, session, safeStorage, BrowserWindow, WebContentsView, ipcMain, Menu, shell, Tray, nativeImage, clipboard } = require('electron')
const fs = require('node:fs/promises')
const http = require('node:http')
const { createHash } = require('node:crypto')
const os = require('node:os')
const path = require('node:path')
const { createDockerClient } = require('./docker-client')
const { collectionID, connectionAddresses, serverOrigins, networkInfo, parseAddresses, bindings, serverURL, pairing, advertise, findServers } = require('./network')

const DATA_DIR = process.env.ARCHIVEBOX_DATA_DIR || path.join(os.homedir(), 'archivebox')
const configuredPort = Number(process.env.ARCHIVEBOX_PORT || 5797)
let PORT = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort < 65536 ? configuredPort : 5797
const IMAGE = process.env.ARCHIVEBOX_IMAGE || 'archivebox/archivebox:latest'
let ORIGIN = `http://archivebox.localhost:${PORT}`
const CONTAINER_PORT = 5797
let network = { any: false, tailnet: true, lan: true, wan: false, custom: '', port: PORT, baseURL: '' }
let activeBindings = []
let localSubdomains = false
const SETUP_MARKER = `${DATA_DIR}.desktop-setup-pending`
const SHELL_FILES = {
    '/': ['text/html', 'index.html'],
    '/index.html': ['text/html', 'index.html'],
    '/jsQR.js': ['text/javascript', 'node_modules/jsqr/dist/jsQR.js'],
    '/renderer.js': ['text/javascript', 'renderer.js'],
    '/styles.css': ['text/css', 'styles.css'],
    '/assets/icon.png': ['image/png', 'assets/icon.png'],
}
let mainWindow = null
let archiveView = null
let remoteView = null
let remoteOrigin = ''
let archiveVisible = true
let archiveTop = 126
let tray = null
let docker = null
let container = null
let shellServer = null
let shellOrigin = null
let quitting = false
let busy = false
let setupNeeded = false
let state = { phase: 'starting', message: 'Opening ArchiveBox…', dataDir: DATA_DIR, origin: ORIGIN, image: IMAGE, network, servers: [], server: '' }
let applyingNetwork = false
let withdraw
let discovered = []

const callDocker = (object, method, ...args) => new Promise((resolve, reject) => {
    object[method](...args, (error, result) => error ? reject(error) : resolve(result))
})
const exists = async filename => {
    try { await fs.access(filename); return true } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
    }
}
const validateNetwork = value => {
    // Existing desktop profiles stored one scope. Preserve local-only profiles
    // and convert the former wildcard into the detected LAN addresses.
    if (value?.scope === 'custom' && ['0.0.0.0', '::'].includes(value.bindAddress)) value = { ...value, scope: 'lan' }
    if (value && ['localhost', 'lan', 'custom'].includes(value.scope)) {
        value = { ...value, tailnet: false, lan: value.scope === 'lan', wan: false, custom: value.scope === 'custom' ? value.bindAddress : '' }
    }
    if (!value || !['tailnet', 'lan', 'wan'].every(key => typeof value[key] === 'boolean') || typeof value.custom !== 'string') throw new Error('Choose the networks to share with.')
    const port = Number(value.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Choose a port between 1 and 65535.')
    const custom = value.custom ? parseAddresses(value.custom).join(', ') : ''
    let baseURL = String(value.baseURL || '').trim()
    if (baseURL) {
        let parsed
        try { parsed = new URL(baseURL) } catch { throw new Error('Enter an HTTP or HTTPS base URL, or leave it blank for automatic addresses.') }
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('The base URL must be an HTTP or HTTPS origin without credentials, a path, query, or fragment.')
        baseURL = parsed.origin
    }
    return { any: value.any === true, tailnet: value.tailnet, lan: value.lan, wan: value.wan, custom, port, baseURL }
}
const setNetwork = next => {
    network = next
    PORT = network.port
    ORIGIN = network.baseURL || `http://archivebox.localhost:${PORT}`
    state = { ...state, network, origin: ORIGIN }
}
const networkFile = () => path.join(app.getPath('userData'), 'network.json')
const serversFile = () => path.join(app.getPath('userData'), 'servers.json')
const saveNetwork = async () => {
    const filename = networkFile()
    await fs.writeFile(filename + '.tmp', JSON.stringify(network, null, 2) + '\n')
    await fs.rename(filename + '.tmp', filename)
}
const setState = (phase, message) => {
    if (phase !== 'running') {
        withdraw?.()
        withdraw = undefined
        activeBindings = []
    }
    if (state.phase !== phase) console.info(`[service] ${state.phase} → ${phase}: ${message}`)
    state = { ...state, phase, message, setupNeeded }
    layoutArchiveView()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('service-state', state)
    updateTray()
}
const trustedSender = event => event.sender === mainWindow?.webContents && event.senderFrame === event.sender.mainFrame && new URL(event.senderFrame.url).origin === shellOrigin
const openExternal = url => {
    try {
        if (['https:', 'http:'].includes(new URL(url).protocol)) void shell.openExternal(url)
    } catch { /* Ignore invalid or privileged external URLs. */ }
}
const configureWindowSecurity = (window, isShell = false, remote = '') => {
    const allowed = url => {
        try {
            const target = new URL(url)
            if (remote) return target.origin === remote
            if (target.origin === shellOrigin || target.origin === ORIGIN) return true
            // Keep replay and authentication in separate Chromium origins.
            const base = new URL(ORIGIN)
            return base.hostname.endsWith('.localhost') && target.protocol === base.protocol &&
                target.port === base.port && target.hostname.endsWith('.' + base.hostname)
        } catch { return false }
    }
    window.webContents.on('will-navigate', (event, url) => {
        if (isShell ? new URL(url).origin !== shellOrigin : !allowed(url)) {
            event.preventDefault()
            if (!isShell && !remote) openExternal(url)
        }
    })
    window.webContents.on('will-frame-navigate', event => {
        if (!allowed(event.url)) event.preventDefault()
    })
    window.webContents.on('will-redirect', (event, url) => {
        if (!allowed(url)) event.preventDefault()
    })
    window.webContents.setWindowOpenHandler(({ url }) => {
        if (!isShell && allowed(url)) void window.webContents.loadURL(url).catch(error => console.error(error.message))
        else if (!remote) openExternal(url)
        return { action: 'deny' }
    })
    // Only the desktop shell can use the scanner. An embedded archive or
    // external site must never inherit access to the camera or microphone.
    const scanner = (contents, permission) => isShell && contents === window.webContents &&
        permission === 'media' && contents.getURL().startsWith(shellOrigin + '/')
    window.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
        callback(scanner(contents, permission) && details.isMainFrame && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'video')
    })
    window.webContents.session.setPermissionCheckHandler((contents, permission, origin, details) =>
        scanner(contents, permission) && new URL(origin).origin === shellOrigin && details.mediaType === 'video')
    window.webContents.on('will-attach-webview', event => event.preventDefault())
}
const startShellServer = async () => {
    shellServer = http.createServer(async (request, response) => {
        const asset = Object.hasOwn(SHELL_FILES, new URL(request.url || '/', shellOrigin).pathname)
            ? SHELL_FILES[new URL(request.url || '/', shellOrigin).pathname] : null
        if (!asset || !['GET', 'HEAD'].includes(request.method)) {
            response.writeHead(404); response.end('Not found'); return
        }
        try {
            const content = await fs.readFile(path.join(__dirname, asset[1]))
            response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': `${asset[0]}; charset=utf-8`, 'X-Content-Type-Options': 'nosniff' })
            response.end(request.method === 'HEAD' ? undefined : content)
        } catch {
            response.writeHead(500); response.end('Unable to load the desktop shell')
        }
    })
    await new Promise((resolve, reject) => {
        shellServer.once('error', reject)
        shellServer.listen(0, '127.0.0.1', resolve)
    })
    shellOrigin = `http://127.0.0.1:${shellServer.address().port}`
}
const layoutArchiveView = () => {
    if (!mainWindow) return
    const { width, height } = mainWindow.getContentBounds()
    const y = Math.min(height, Math.round(archiveTop * mainWindow.webContents.getZoomFactor()))
    const active = remoteView || archiveView
    active?.setBounds({ x: 0, y, width, height: Math.max(0, height - y) })
    archiveView?.setVisible(archiveVisible && !remoteView && state.phase === 'running')
    remoteView?.setVisible(archiveVisible)
}
const navigateArchive = route => {
    if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('//')) return
    if (state.server) {
        void useServer(state.server, route).catch(showServerError)
        return
    }
    if (!mainWindow || state.phase !== 'running') return
    if (!archiveView) {
        archiveView = new WebContentsView({ webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } })
        archiveView.webContents.setUserAgent(archiveView.webContents.getUserAgent() + ' ArchiveBoxNative/Electron')
        configureWindowSecurity(archiveView)
        archiveView.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
            if (isMainFrame && code !== -3 && !quitting) setState('error', `Unable to load ${url}: ${description}. Try restarting ArchiveBox.`)
        })
        mainWindow.contentView.addChildView(archiveView)
        layoutArchiveView()
    }
    const location = new URL(ORIGIN + route)
    if (localSubdomains) {
        const role = route.startsWith('/public/') ? 'web' : 'admin'
        location.hostname = role + '.' + location.hostname
    }
    void archiveView.webContents.loadURL(location.href).catch(error => console.error(error.message))
}
// Keep a stable record ID when adding an address. Each origin still gets
// a distinct Chromium session, including when two origins share a hostname.
const serverRecord = (values, savedID) => {
    const origins = serverOrigins(values)
    const id = savedID || createHash('sha256').update(JSON.stringify([...origins].sort())).digest('hex')
    const label = origins.reduce((best, current) => current.length < best.length ? current : best)
    return { id, label, origins }
}
// Rebuild remote browser sessions from a verified key after a restart. A
// persistent cookie could otherwise go to a new occupant of a LAN address.
const partition = (server, origin) => 'archivebox-' + createHash('sha256').update(server.id + origin).digest('hex')
// IPC sends state.servers to the picker. Keep credentials entirely in the
// main process and persist only OS-encrypted data, bound to its server ID.
const credentials = new Map()
const signingIn = new Map()
const hasKeyStore = async () => await safeStorage.isAsyncEncryptionAvailable() &&
    (process.platform !== 'linux' || !['unknown', 'basic_text'].includes(safeStorage.getSelectedStorageBackend()))
const saveServers = async () => {
    const filename = serversFile()
    const records = state.servers.map(({ id, origins }) => ({ id, origins, encrypted: credentials.get(id)?.encrypted }))
    await fs.writeFile(filename + '.tmp', JSON.stringify(records) + '\n', { mode: 0o600 })
    await fs.rename(filename + '.tmp', filename)
}
const restoreKey = async (server, encrypted) => {
    if (!encrypted || !await hasKeyStore()) return
    try {
        const { result } = await safeStorage.decryptStringAsync(Buffer.from(encrypted, 'base64'))
        const key = JSON.parse(result)
        if (key.id === server.id && key.token && (!key.expires || Date.parse(key.expires) > Date.now())) {
            credentials.set(server.id, { ...key, encrypted })
        }
    } catch { console.warn('Unable to open the saved API key. Sign in again.') }
}
const isLoginCookie = cookie => /^archivebox_sessionid_[a-f0-9]{8,32}$/.test(cookie.name)
const apiPost = {
    method: 'POST', redirect: 'error', body: '{}', cache: 'no-store',
}
const saveLogin = async (server, origin, browser) => {
    const cookies = await browser.cookies.get({ url: origin })
    const login = cookies.find(isLoginCookie)
    const saved = credentials.get(server.id)
    if (!login || saved?.collection || (saved && saved.origin !== origin)) return
    const csrf = cookies.find(cookie => cookie.name === login.name.replace('sessionid_', 'csrftoken_'))
    if (!csrf) return
    const collection = await collectionID(origin)
    if (saved && !collection) return

    // Chromium attaches only the cookies for this partition. Never read the
    // password or expose the resulting token to the website or the picker.
    const response = await browser.fetch(origin + '/api/v1/auth/get_api_token', {
        ...apiPost, credentials: 'include', bypassCustomProtocolHandlers: true,
        headers: { 'Content-Type': 'application/json', Origin: origin, 'X-CSRFToken': csrf.value },
        signal: globalThis.AbortSignal.timeout(8000),
    })
    if (!response.ok) return
    const { success, token, expires } = await response.json()
    if (!success || !token) return
    const key = { id: server.id, collection, origin, secure: origin.startsWith('https:'), token, expires }
    if (await hasKeyStore()) key.encrypted = (await safeStorage.encryptStringAsync(JSON.stringify(key))).toString('base64')
    if (!(await browser.cookies.get({ url: origin, name: login.name })).some(cookie => cookie.value === login.value) ||
        !state.servers.includes(server) || credentials.get(server.id) !== saved) return
    credentials.set(server.id, key)
    await saveServers()
}
const signOut = async server => {
    if (!credentials.delete(server.id)) return
    await Promise.all([saveServers(), ...server.origins.map(origin => session.fromPartition(partition(server, origin)).clearData({ dataTypes: ['cookies'] }))])
}
const observeLogin = (server, origin, contents) => {
    const browser = contents.session
    const changed = (_event, cookie, cause, removed) => {
        const key = credentials.get(server.id)
        // Chromium sends a removal before overwriting a cookie. Only revoke
        // the other browser sessions when this one was actually signed out.
        if (key && isLoginCookie(cookie) && removed && cause !== 'overwrite') {
            void signOut(server).catch(() => console.warn('Unable to clear saved sign-in.'))
        }
    }
    browser.cookies.on('changed', changed)
    contents.once('destroyed', () => browser.cookies.off('changed', changed))
    contents.on('did-finish-load', () => {
        if (new URL(contents.getURL()).origin === origin && !credentials.get(server.id)?.collection && !signingIn.has(server.id)) {
            signingIn.set(server.id, saveLogin(server, origin, browser)
                .catch(() => console.warn('Automatic server sign-in unavailable.'))
                .finally(() => signingIn.delete(server.id)))
        }
    })
}
const openSession = async (server, origin, key) => {
    const browser = session.fromPartition(partition(server, origin))
    if ((await browser.cookies.get({ url: origin })).some(isLoginCookie)) return
    if (credentials.get(server.id) !== key) throw new Error('Server sign-in changed.')
    // The caller has just checked this origin's collection ID without any
    // credentials. Use the key once to mint a new host-only browser cookie.
    const response = await fetch(origin + '/api/v1/auth/browser_session', {
        ...apiPost, credentials: 'omit',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key.token },
        signal: globalThis.AbortSignal.timeout(8000),
    })
    if ([401, 403].includes(response.status)) return signOut(server)
    if (!response.ok) throw new Error('Unable to sign in to this archive.')
    const { admin_url, cookie } = await response.json()
    const secure = origin.startsWith('https:')
    if (new URL(admin_url).origin !== origin || !cookie?.value || !isLoginCookie(cookie) ||
        (cookie.secure && !secure) || !(cookie.expires > Date.now() / 1000) || credentials.get(server.id) !== key) {
        throw new Error('Invalid ArchiveBox session.')
    }
    await browser.cookies.set({
        url: origin, name: cookie.name, value: cookie.value, path: '/', httpOnly: true, secure,
        expirationDate: cookie.expires, sameSite: 'lax',
    })
}
const closeRemote = () => {
    if (remoteView) {
        mainWindow.contentView.removeChildView(remoteView)
        remoteView.webContents.close()
    }
    remoteView = null
    remoteOrigin = state.server = ''
    layoutArchiveView()
}
const showServerError = () => {
    mainWindow?.webContents.send('navigate', 'settings')
    mainWindow?.webContents.send('server-error')
}

// Chromium transport errors include DNS, timeouts, and disconnected networks.
// Certificate, policy, and application errors must remain visible to the user.
const transportFailure = code => [-7, -21, -100, -101, -102, -103, -104, -105, -106, -109, -118, -137].includes(code)

// Only probe with unauthenticated HEAD. Never replay form submissions or
// forward a request, its credentials, or a query string to another origin.
const useServer = async (id, route = '/public/', action = '', failed = '') => {
    if (!id) {
        if (action) return ORIGIN
        closeRemote()
        return state
    }
    const server = state.servers.find(entry => entry.id === id)
    if (!server) throw new Error('Find the server again.')
    // A route change immediately after login can race the key exchange.
    await signingIn.get(server.id)
    const key = credentials.get(server.id)
    const check = async origin => {
        const collection = await collectionID(origin)
        if (key && ((key.secure && !origin.startsWith('https:')) ||
            (key.collection ? key.collection !== collection : key.origin !== origin))) {
            throw new Error('ArchiveBox collection changed.')
        }
        return origin
    }
    const current = id === state.server && failed !== remoteOrigin && remoteOrigin
    const origin = current && await check(current).catch(() => '') ||
        await Promise.any(server.origins.filter(url => url !== current && url !== failed).map(check))
    if (action) return origin
    if (current === origin && remoteView) {
        await remoteView.webContents.loadURL(origin + route).catch(error => {
            // did-fail-load below handles transport failures. Chromium also
            // reports cancellation here when another navigation took over.
            if (error.errno !== -3 && !transportFailure(error.errno)) throw error
        })
        return state
    }
    if (key) await openSession(server, origin, key)
    const next = new WebContentsView({ webPreferences: { partition: partition(server, origin), sandbox: true, nodeIntegration: false, contextIsolation: true } })
    next.webContents.setUserAgent(next.webContents.getUserAgent() + ' ArchiveBoxNative/Electron')
    configureWindowSecurity(next, false, origin)
    observeLogin(server, origin, next.webContents)
    try { await next.webContents.loadURL(origin + route) }
    catch (error) { next.webContents.close(); throw error }
    // Recovery always opens a fresh GET. A form may have reached the
    // old address already, so never resend the original request.
    next.webContents.on('did-fail-load', (_event, code, _message, _url, mainFrame) => {
        if (mainFrame && transportFailure(code) && next === remoteView) {
            void useServer(id, '/public/', '', origin).catch(showServerError)
        }
    })
    if (!mainWindow || !state.servers.includes(server)) {
        next.webContents.close()
        throw new Error('Server was closed.')
    }
    closeRemote()
    mainWindow.contentView.addChildView(next)
    remoteView = next
    remoteOrigin = origin
    state.server = id
    layoutArchiveView()
    return state
}
const addressAction = async action => {
    const origin = await useServer(state.server, undefined, action)
    if (action === 'copy-address') clipboard.writeText(origin)
    else openExternal(origin)
}
const clearSessions = async record => {
    credentials.delete(record.id)
    for (const origin of record.origins) await session.fromPartition(partition(record, origin)).clearData()
}
const selectServer = async (id, forget = false) => {
    if (forget) {
        const record = state.servers.find(server => server.id === id)
        if (!record) throw new Error('Unknown server.')
        if (id === state.server) closeRemote()
        state.servers = state.servers.filter(server => server !== record)
        await saveServers()
        await clearSessions(record)
        return state
    }
    if (!id || state.servers.some(server => server.id === id)) return useServer(id)
    const origins = discovered.includes(id + '/') ? [id] : connectionAddresses(id)
    const matches = state.servers.filter(server => origins.some(origin => server.origins.includes(origin)))
    const known = matches.find(server => origins.every(origin => server.origins.includes(origin)))
    if (known) return useServer(known.id)

    // A rescan may replace a LAN address, or link two individually discovered
    // addresses. Check each new origin against a live address of each saved
    // server before attaching it. Never carry cookies to the new origin.
    const active = matches.find(server => server.id === state.server) || matches[0]
    const previous = matches.flatMap(server => server.origins)
    const added = origins.filter(origin => !previous.includes(origin))
    if (active) {
        const ids = await Promise.all([
            ...matches.map(server => Promise.any(server.origins.map(collectionID))),
            ...added.map(collectionID),
        ])
        if (!ids[0] || new Set(ids).size !== 1 || matches.some(server => {
            const key = credentials.get(server.id)
            return key && key.collection !== ids[0]
        })) throw new Error('The addresses belong to different ArchiveBox collections.')
    }
    // The active browser's login and logout listeners retain this object.
    const record = Object.assign(active || {}, serverRecord([...new Set([...previous, ...added])], active?.id))
    state.servers = [...state.servers.filter(server => !matches.includes(server)), record]
    await saveServers()
    mainWindow.webContents.send('service-state', state)
    for (const server of matches) if (server !== active) await clearSessions(server)
    return useServer(record.id)
}
const openWindow = async route => {
    if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
        mainWindow.focus()
        if (route) mainWindow.webContents.send('navigate', route)
        return
    }
    mainWindow = new BrowserWindow({
        width: 1280, height: 860, minWidth: 800, minHeight: 600,
        frame: false, show: false, backgroundColor: '#f7f8fc',
        icon: path.join(__dirname, 'assets', 'icon.png'),
        webPreferences: {
            contextIsolation: true, nodeIntegration: false, sandbox: true,
            partition: 'archivebox-shell', preload: path.join(__dirname, 'preload.js'), webSecurity: true,
        },
    })
    configureWindowSecurity(mainWindow, true)
    mainWindow.on('resize', layoutArchiveView)
    layoutArchiveView()
    mainWindow.once('ready-to-show', () => mainWindow?.show())
    mainWindow.on('closed', () => {
        archiveView?.webContents.close()
        remoteView?.webContents.close()
        // Closing the window keeps the desktop app in the tray. Menu and
        // tray actions must still address the server selected by the user.
        remoteView = null
        archiveView = null
        mainWindow = null
    })
    await mainWindow.loadURL(`${shellOrigin}/index.html?route=${encodeURIComponent(route || '/public/')}`)
    if (state.server) navigateArchive(route && route !== 'settings' ? route : '/public/')
}
const createApplicationMenu = () => {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
        { label: 'File', submenu: [
            { label: 'View Archive', click: () => void openWindow('/public/') },
            { label: 'Add URLs', click: () => void openWindow('/add/') },
            { type: 'separator' },
            { label: 'Open in Browser', click: () => void addressAction('open-browser').catch(showServerError) },
            { label: 'Copy Server Address', click: () => void addressAction('copy-address').catch(showServerError) },
            { label: 'Settings', click: () => void openWindow('settings') },
            { label: 'Quit ArchiveBox', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
        ] },
        { label: 'Archive', submenu: [
            { label: 'View Archive', click: () => void openWindow('/public/') },
            { label: 'Add URLs', click: () => void openWindow('/add/') },
            { label: 'Manage Users', click: () => void openWindow('/admin/auth/user/') },
        ] },
        { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
        { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'togglefullscreen' }] },
        { label: 'Help', submenu: [
            { label: 'ArchiveBox documentation', click: () => openExternal('https://docs.archivebox.io') },
            { label: 'Get Docker Desktop', click: () => openExternal('https://www.docker.com/products/docker-desktop/') },
        ] },
    ]))
}
const stopContainer = async () => {
    if (!container) return
    const current = container
    try { await callDocker(current, 'stop', { t: 10 }) } catch (error) {
        if (![304, 404].includes(error.statusCode)) throw error
    }
    try { await callDocker(current, 'remove', { force: true }) } catch (error) {
        if (error.statusCode !== 404) throw error
    }
    container = null
}
const pullImage = async () => {
    setState('pulling', 'Downloading ArchiveBox. The first download can take several minutes…')
    const stream = await callDocker(docker, 'pull', IMAGE)
    await new Promise((resolve, reject) => docker.modem.followProgress(stream,
        error => error ? reject(error) : resolve(),
        progress => setState('pulling', `${progress.status || 'Downloading ArchiveBox'}${progress.progress ? ` ${progress.progress}` : ''}`)))
}
const runSetupCommand = async (args, env = []) => {
    const task = await callDocker(docker, 'createContainer', {
        Image: IMAGE, Cmd: ['archivebox', ...args], Env: env,
        HostConfig: { Binds: [`${DATA_DIR}:/data`] },
    })
    try {
        await callDocker(task, 'start')
        const result = await callDocker(task, 'wait')
        if (result.StatusCode !== 0) {
            const logs = await callDocker(task, 'logs', { stdout: true, stderr: true, tail: 30 })
            throw new Error(`ArchiveBox setup failed (${result.StatusCode}): ${logs.toString('utf8')}`)
        }
    } finally {
        await callDocker(task, 'remove', { force: true })
    }
}
const waitForService = async () => {
    const deadline = Date.now() + 120000
    while (Date.now() < deadline && !quitting) {
        const details = await callDocker(container, 'inspect')
        if (!details.State.Running) {
            const logs = await callDocker(container, 'logs', { stdout: true, stderr: true, tail: 20 })
            throw new Error(`ArchiveBox exited: ${logs.toString('utf8')}`)
        }
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 3000)
        try {
            const response = await fetch(`http://127.0.0.1:${PORT}/health/`, { redirect: 'manual', signal: controller.signal })
            if (response.ok && response.headers.get('X-ArchiveBox-Health') === 'OK') return
        } catch { /* The container may still be initializing the server. */ }
        finally { clearTimeout(timeout) }
        await new Promise(resolve => setTimeout(resolve, 1000))
    }
    throw new Error('ArchiveBox did not become ready within two minutes. Check Docker and restart the service.')
}
const startDocker = async (credentials, update = false) => {
    if (busy || quitting) return state
    if (setupNeeded && !credentials) {
        setState('setup', 'Create your local ArchiveBox administrator account.'); return state
    }
    busy = true
    try {
        setState('connecting', 'Connecting to Docker. Make sure Docker Desktop is installed and running.')
        docker = docker || createDockerClient({ timeout: 100000 })
        await callDocker(docker, 'ping')
        await fs.mkdir(DATA_DIR, { recursive: true })
        if (update || setupNeeded) await pullImage()
        else {
            try { await callDocker(docker.getImage(IMAGE), 'inspect') } catch (error) {
                if (error.statusCode !== 404) throw error
                await pullImage()
            }
        }
        if (quitting) return state
        if (setupNeeded) {
            setState('starting', 'Initializing your archive and administrator account…')
            await fs.writeFile(SETUP_MARKER, '')
            await runSetupCommand(['init', '--quick'])
            await runSetupCommand(['manage', 'createsuperuser', '--noinput', '--username', credentials.username, '--email', credentials.email || ''], [`DJANGO_SUPERUSER_PASSWORD=${credentials.password}`])
            await fs.rm(SETUP_MARKER)
            setupNeeded = false
        }
        if (quitting) return state
        await stopContainer()
        setState('starting', 'Starting the local ArchiveBox server…')
        const info = await networkInfo()
        // Only an explicit Any selection should follow new interfaces. Keep
        // Bonjour restricted to the sharing networks even with Any.
        const selected = bindings(network.any ? { ...network, lan: true, tailnet: true, wan: true } : network, info)
        const hosts = network.any ? ['0.0.0.0', '::'] : selected.map(item => item.address)
        if (!selected.some(item => item.address === '127.0.0.1')) throw new Error('The local loopback interface is unavailable.')
        const trusted = new Set((network.any ? info.addresses : selected).filter(item => !item.scopeid).map(({ address }) => new URL(serverURL(address, PORT)).origin))
        // Local replay needs a canonical hostname for isolated snapshot origins.
        // A shared archive must accept the host each peer actually connected to.
        const shared = network.any || selected.some(item => !item.internal)
        const baseURL = network.baseURL || (shared ? '' : ORIGIN)
        localSubdomains = !!baseURL && new URL(baseURL).hostname.endsWith('.localhost')
        const mode = localSubdomains ? 'safe-subdomains-fullreplay' : 'safe-onedomain-nojsreplay'
        trusted.add(ORIGIN)
        container = await callDocker(docker, 'createContainer', {
            Image: IMAGE, Cmd: ['archivebox', 'server', `0.0.0.0:${CONTAINER_PORT}`],
            Env: [`BASE_URL=${baseURL}`, `CSRF_TRUSTED_ORIGINS=${[...trusted].join(',')}`, `SERVER_SECURITY_MODE=${mode}`],
            HostConfig: {
                Binds: [`${DATA_DIR}:/data`],
                PortBindings: { [`${CONTAINER_PORT}/tcp`]: hosts.map(HostIp => ({ HostIp, HostPort: String(PORT) })) },
            },
            ExposedPorts: { [`${CONTAINER_PORT}/tcp`]: {} },
            name: process.env.ARCHIVEBOX_CONTAINER_NAME || `archivebox-desktop-${process.pid}`,
        })
        await callDocker(container, 'start')
        await waitForService()
        activeBindings = network.any ? info.addresses.filter(item => !item.scopeid) : selected
        const announced = selected.filter(item => !item.internal && !info.wan.includes(item)).map(item => advertise(item, PORT))
        withdraw = () => announced.forEach(stop => stop())
        setState('running', 'Connected • Local ArchiveBox')
        monitorContainer(container)
    } catch (error) {
        console.error(`[X] Failed to start ArchiveBox: ${error.message}`)
        setState('error', `${error.message}\nMake sure Docker is running, then try again. Your archive is saved in ${DATA_DIR}.`)
    } finally { busy = false }
    return state
}
const monitorContainer = current => {
    setTimeout(async () => {
        if (quitting || container !== current || state.phase !== 'running') return
        try {
            const details = await callDocker(current, 'inspect')
            if (!details.State.Running) throw new Error('The ArchiveBox container stopped unexpectedly. Restart it to continue.')
            monitorContainer(current)
        } catch (error) { setState('error', error.message) }
    }, 5000)
}
const updateTray = () => {
    if (!tray) return
    tray.setContextMenu(Menu.buildFromTemplate([
        { label: `ArchiveBox: ${state.phase}`, enabled: false },
        { label: 'Open ArchiveBox', click: () => void openWindow() },
        { label: 'Add URLs', click: () => void openWindow('/add/') },
        { label: 'Admin', click: () => void openWindow('/admin/') },
        { label: 'Open in Browser', click: () => void addressAction('open-browser').catch(showServerError) },
        { label: 'Copy Server Address', click: () => void addressAction('copy-address').catch(showServerError) },
        { label: 'Settings', click: () => void openWindow('settings') },
        { type: 'separator' },
        { label: 'Shut Down Server & Quit', click: () => app.quit() },
    ]))
}

ipcMain.on('archive-navigate', (event, route) => {
    if (trustedSender(event)) navigateArchive(route)
})
ipcMain.on('archive-top', (event, top) => {
    if (!trustedSender(event) || !Number.isFinite(top) || top < 0 || top > mainWindow.getContentBounds().height) return
    archiveTop = top
    layoutArchiveView()
})
ipcMain.on('archive-visible', (event, visible) => {
    if (!trustedSender(event)) return
    archiveVisible = visible === true
    layoutArchiveView()
})
ipcMain.handle('service-state', event => {
    if (!trustedSender(event)) throw new Error('Untrusted window')
    return state
})
ipcMain.handle('service-action', async (event, action, credentials) => {
    if (!trustedSender(event)) throw new Error('Untrusted window')
    if (action === 'network-info') {
        const info = await networkInfo()
        const active = state.phase === 'running' ? await pairing(activeBindings, PORT, network.baseURL) : undefined
        return { ...info, active }
    }
    if (action === 'find-servers') return discovered = await findServers(credentials.trim(), network)
    if (action === 'view-server' || action === 'forget-server') return selectServer(credentials, action === 'forget-server')
    if (action === 'copy-network-address') {
        const valid = credentials === ORIGIN + '/' || activeBindings.some(({ address }) => credentials === serverURL(address, PORT))
        if (state.phase !== 'running' || !valid) throw new Error('Check the current server address.')
        clipboard.writeText(credentials)
        return
    }
    if ((busy || applyingNetwork) && ['start', 'restart', 'update', 'stop', 'save-network'].includes(action)) throw new Error('Wait for the current service operation to finish.')
    if (action === 'save-network') {
        const next = validateNetwork(credentials)
        const previous = network
        applyingNetwork = true
        try {
            if (!next.any && next.custom) {
                const { addresses } = await networkInfo()
                if (parseAddresses(next.custom).some(ip => !addresses.some(item => item.address === ip))) throw new Error('Choose addresses assigned to this computer.')
            }
            setNetwork(next)
            if (!setupNeeded) {
                await startDocker()
                if (state.phase !== 'running') throw new Error(state.message)
            }
            await saveNetwork()
            if (setupNeeded) setState('setup', 'Network settings saved. Create your administrator account to continue.')
            return state
        } catch (error) {
            if (network === previous) throw error
            setNetwork(previous)
            if (!setupNeeded) await startDocker()
            else setState('setup', 'Create your local ArchiveBox administrator account.')
            throw new Error(`Network settings were not saved: ${error.message}`)
        } finally { applyingNetwork = false }
    }
    if (action === 'start' || action === 'restart' || action === 'update') {
        if (setupNeeded && credentials) {
            if (typeof credentials.username !== 'string' || !/^[\w.@+-]{1,150}$/.test(credentials.username) || typeof credentials.password !== 'string' || credentials.password.length < 8 || (credentials.email && typeof credentials.email !== 'string')) {
                throw new Error('Enter a valid username and a password of at least eight characters.')
            }
        }
        if (action === 'start' && state.phase === 'running') return state
        console.info(`[service] action: ${action}`)
        return startDocker(credentials, action === 'update')
    }
    if (action === 'stop') {
        busy = true
        setState('stopping', 'Stopping ArchiveBox…')
        try { await stopContainer(); setState('stopped', 'ArchiveBox is stopped. Your saved archive is safe.') }
        catch (error) { setState('error', error.message) }
        finally { busy = false }
    } else if (action === 'open-data') {
        await fs.mkdir(DATA_DIR, { recursive: true })
        const error = await shell.openPath(DATA_DIR)
        if (error) throw new Error(error)
    } else if (action === 'open-browser' || action === 'copy-address') await addressAction(action)
    else if (action === 'open-logs') {
        const error = await shell.openPath(path.join(DATA_DIR, 'logs'))
        if (error) throw new Error(error)
    } else if (action === 'docker-help') openExternal('https://www.docker.com/products/docker-desktop/')
    return state
})
ipcMain.on('menu-open', (event, label) => {
    if (trustedSender(event)) Menu.getApplicationMenu()?.items.find(item => item.label === label)?.submenu?.popup({ window: mainWindow })
})
for (const action of ['close', 'maximize', 'minimize']) {
    ipcMain.on(`window-${action}`, event => {
        if (!trustedSender(event)) return
        if (action === 'maximize' && mainWindow.isMaximized()) mainWindow.unmaximize()
        else mainWindow[action]()
    })
}

const bootstrap = async () => {
    if (require('electron-squirrel-startup')) return
    if (!app.requestSingleInstanceLock()) { app.quit(); return }
    if (process.platform === 'win32') app.setAppUserModelId('com.archivebox.desktop')
    // OS link handlers deliver the URL in argv on Windows/Linux and
    // open-url on macOS, including while the app is already running.
    const fromArgs = argv => argv.find(arg => arg.startsWith('archivebox://connect?'))
    let pending = fromArgs(process.argv)
    let ready = false
    const connect = async link => {
        if (!ready) { pending = link; return }
        await openWindow()
        if (link) mainWindow.webContents.send('connect', link)
    }
    app.on('open-url', (event, link) => { event.preventDefault(); void connect(link) })
    app.on('second-instance', (_event, argv) => void connect(fromArgs(argv)))
    if (app.isPackaged && process.platform !== 'darwin') app.setAsDefaultProtocolClient('archivebox')
    app.on('activate', () => void openWindow())
    app.on('window-all-closed', () => { if (!tray) app.quit() })
    app.on('before-quit', event => {
        if (quitting) return
        event.preventDefault()
        quitting = true
        void (async () => {
            console.info('[shutdown] Waiting for the current service operation…')
            while (busy || applyingNetwork) await new Promise(resolve => setTimeout(resolve, 100))
            console.info('[shutdown] Stopping the ArchiveBox container…')
            withdraw?.()
            await stopContainer()
            console.info('[shutdown] Closing desktop HTTP connections…')
            if (shellServer) await new Promise(resolve => {
                shellServer.close(resolve)
                shellServer.closeAllConnections()
            })
            console.info('[shutdown] Service and desktop HTTP server stopped.')
        })().catch(error => console.error(error)).finally(() => {
            tray?.destroy()
            tray = null
            console.info('[shutdown] Exiting ArchiveBox.')
            app.quit()
        })
    })
    await app.whenReady()
    try { setNetwork(validateNetwork(JSON.parse(await fs.readFile(networkFile(), 'utf8')))) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (await exists(serversFile())) {
        const addresses = JSON.parse(await fs.readFile(serversFile(), 'utf8'))
        for (const entry of addresses) {
            try {
                // Older versions stored either one URL or an array of URLs.
                const origins = typeof entry === 'string' ? [entry] : entry.origins || entry
                const server = serverRecord(origins, entry.id)
                state.servers.push(server)
                await restoreKey(server, entry.encrypted)
            }
            catch { console.warn('Ignored an invalid saved server.') }
        }
    }
    if (process.platform === 'darwin') app.dock.setIcon(path.join(__dirname, 'assets', 'icon.png'))
    await startShellServer()
    createApplicationMenu()
    try {
        const trayIcon = nativeImage.createFromPath(path.join(__dirname, 'assets', process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'))
        if (process.platform === 'darwin') trayIcon.setTemplateImage(true)
        tray = new Tray(trayIcon)
        tray.setToolTip('ArchiveBox')
        if (process.platform !== 'darwin') tray.on('click', () => void openWindow())
        updateTray()
    } catch (error) { console.warn(`Tray unavailable: ${error.message}`) }
    setupNeeded = !await exists(path.join(DATA_DIR, 'index.sqlite3')) || await exists(SETUP_MARKER)
    await openWindow()
    ready = true
    if (pending) await connect(pending)
    void startDocker()
}
void bootstrap().catch(error => {
    console.error(`[X] ArchiveBox failed to start: ${error.stack || error.message}`)
    app.quit()
})
