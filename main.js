const { app, BrowserWindow, WebContentsView, ipcMain, Menu, shell, Tray, nativeImage, clipboard } = require('electron')
const fs = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { createDockerClient } = require('./docker-client')

const { networkInfo, parseAddresses, bindings, serverURL, pairing, advertise, findServers } = require('./network')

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
    '/renderer.js': ['text/javascript', 'renderer.js'],
    '/styles.css': ['text/css', 'styles.css'],
    '/assets/icon.png': ['image/png', 'assets/icon.png'],
}
let mainWindow = null
let archiveView = null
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
let state = { phase: 'starting', message: 'Opening ArchiveBox…', dataDir: DATA_DIR, origin: ORIGIN, image: IMAGE, network }
let applyingNetwork = false
let withdraw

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
const configureWindowSecurity = (window, isShell = false) => {
    const allowed = url => {
        try {
            const target = new URL(url)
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
            if (!isShell) openExternal(url)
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
        else openExternal(url)
        return { action: 'deny' }
    })
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    window.webContents.session.setPermissionCheckHandler(() => false)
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
    if (!archiveView || !mainWindow) return
    const { width, height } = mainWindow.getContentBounds()
    const y = Math.min(height, Math.round(archiveTop * mainWindow.webContents.getZoomFactor()))
    archiveView.setBounds({ x: 0, y, width, height: Math.max(0, height - y) })
    archiveView.setVisible(archiveVisible && state.phase === 'running')
}
const navigateArchive = route => {
    if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('//')) return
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
            preload: path.join(__dirname, 'preload.js'), webSecurity: true,
        },
    })
    configureWindowSecurity(mainWindow, true)
    mainWindow.on('resize', layoutArchiveView)
    layoutArchiveView()
    mainWindow.once('ready-to-show', () => mainWindow?.show())
    mainWindow.on('closed', () => {
        archiveView?.webContents.close()
        archiveView = null
        mainWindow = null
    })
    await mainWindow.loadURL(`${shellOrigin}/index.html?route=${encodeURIComponent(route || '/public/')}`)
}
const createApplicationMenu = () => {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
        { label: 'File', submenu: [
            { label: 'View Archive', click: () => void openWindow('/public/') },
            { label: 'Add URLs', click: () => void openWindow('/add/') },
            { type: 'separator' },
            { label: 'Open in Browser', click: () => openExternal(ORIGIN) },
            { label: 'Copy Server Address', click: () => clipboard.writeText(ORIGIN) },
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
        // Bonjour and QR addresses restricted to the sharing networks.
        const selected = bindings(network.any ? { ...network, lan: true, tailnet: true, wan: false } : network, info)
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
        activeBindings = selected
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
        { label: 'Open in Browser', click: () => openExternal(ORIGIN) },
        { label: 'Copy Server Address', click: () => clipboard.writeText(ORIGIN) },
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
        const active = state.phase === 'running' ? await pairing(activeBindings, PORT) : undefined
        return { ...info, active }
    }
    if (action === 'find-servers') return findServers(credentials.trim(), network)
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
    } else if (action === 'open-browser') openExternal(ORIGIN)
    else if (action === 'copy-address') clipboard.writeText(ORIGIN)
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
    app.on('second-instance', () => void openWindow())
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
    void startDocker()
}
void bootstrap().catch(error => {
    console.error(`[X] ArchiveBox failed to start: ${error.stack || error.message}`)
    app.quit()
})
