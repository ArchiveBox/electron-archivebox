let state = null
let route = new URLSearchParams(window.location.search).get('route') || '/public/'
let settingsOpen = route === 'settings'
let networkSaving = false
let renderedNetwork = ''
let networkVersion = 0
const element = id => document.getElementById(id)
const busyPhases = ['connecting', 'pulling', 'starting', 'stopping']
const normalizeRoute = value => value?.startsWith('/') && !value.startsWith('//') ? value : '/public/'
let interfaces
const choices = ['tailnet', 'lan', 'wan', 'custom']
let selected = {}
const updateOptions = () => {
    const address = element('network-bind-address')
    const disabled = networkSaving || busyPhases.includes(state.phase)
    // Any temporarily hides the individual selections. Unchecking it restores
    // them, while choosing a specific interface starts a new selection.
    for (const key of choices) element('network-' + key).checked = !element('network-any').checked && !!selected[key]
    element('network-custom').disabled = disabled
    address.disabled = disabled
    address.required = element('network-custom').checked && !element('network-any').checked
    address.hidden = !address.required
    for (const key of ['tailnet', 'lan', 'wan']) {
        const input = element('network-' + key)
        const available = key === 'tailnet' ? !!interfaces?.tailnet : !!interfaces?.[key].length
        input.disabled = !available || disabled
        if (key !== 'tailnet') input.parentElement.hidden = !available
    }
}
const refreshNetwork = async () => {
    if (!settingsOpen) return
    const version = ++networkVersion
    const info = await window.archivebox.action('network-info')
    if (version !== networkVersion || !settingsOpen) return
    interfaces = info
    element('tailscale-guide').hidden = !!info.tailnet
    element('tailscale-guide').href = `https://tailscale.com/docs/install/${info.platform}`
    element('network-tailnet').title = info.tailnet || ''
    for (const key of ['lan', 'wan']) element('network-' + key).title = info[key].map(item => item.address).join(', ')
    updateOptions()
    element('network-pairing').hidden = !info.active
    if (!info.active) return
    const list = element('network-addresses')
    list.replaceChildren()
    for (const url of new Set([...info.active.urls, state.origin + '/'])) {
        const row = document.createElement('div')
        row.className = 'network-row'
        const code = document.createElement('code')
        code.textContent = url
        if (!list.children.length) code.id = 'network-address'
        const copy = document.createElement('button')
        copy.type = 'button'
        copy.className = 'toolbar-button'
        copy.textContent = 'Copy address'
        copy.addEventListener('click', async () => {
            try {
                await window.archivebox.action('copy-network-address', url)
                copy.textContent = 'Address copied'
                setTimeout(() => { copy.textContent = 'Copy address' }, 1800)
            } catch { await refreshNetwork() }
        })
        row.append(code, copy)
        list.append(row)
    }
    element('network-qr').hidden = !info.active.qr
    if (info.active.qr) {
        element('guest-address').textContent = info.active.urls.join(' · ')
        element('guest-image').src = info.active.qr
    } else element('guest-qr').close()
}
const setArchiveRoute = value => {
    if (value === 'settings') { settingsOpen = true; renderState(state); return }
    settingsOpen = false
    route = normalizeRoute(value)
    if (state?.phase === 'running' || state?.server) {
        window.archivebox.navigate(route)
    }
    renderState(state)
}
const serverError = (message = 'Could not open the archive. Check the server address and try again.') => {
    settingsOpen = true
    renderState(state)
    element('network-results').textContent = message
    element('network-search').scrollIntoView({ block: 'center' })
}
const switchServer = async (origin, forget = false) => {
    const choice = element('server-choice')
    if (choice.disabled) return
    choice.disabled = true
    choice.value = state.server
    try {
        const next = await window.archivebox.action(forget ? 'forget-server' : 'view-server', origin)
        if (!forget || state.server === origin) {
            settingsOpen = forget
            route = '/public/'
            if (!next.server && next.phase === 'running') window.archivebox.navigate(route)
        }
        element('network-results').replaceChildren()
        element('network-host').value = ''
        renderState(next)
    } catch {
        serverError()
    } finally { choice.disabled = false }
}
const serverRow = (label, origin, saved = false) => {
    const row = document.createElement('div')
    row.className = 'network-row'
    const name = document.createElement('span')
    name.textContent = label
    row.append(name)
    if (saved && origin) {
        const forget = document.createElement('button')
        forget.type = 'button'
        forget.className = 'menu-item'
        forget.textContent = 'Forget'
        forget.addEventListener('click', () => switchServer(origin, true))
        row.append(forget)
    }
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'toolbar-button'
    open.textContent = 'View archive'
    open.addEventListener('click', () => switchServer(origin))
    row.append(open)
    return row
}
const renderServers = () => {
    const choice = element('server-choice')
    const list = element('saved-servers')
    list.replaceChildren()
    choice.replaceChildren()
    for (const { label, id, origins } of [{ label: 'Localhost', id: '' }, ...state.servers]) {
        const option = new window.Option(label, id)
        choice.add(option)
        if (!state.servers.length) continue
        const row = serverRow(label, id, true)
        if (origins) row.title = option.title = origins.join('\n')
        list.append(row)
    }
    choice.add(new window.Option('Add server…', 'add'))
    choice.value = state.server
}
const renderState = next => {
    if (!next) return
    const wasRunning = state?.phase === 'running'
    const openingSettings = settingsOpen && element('settings-panel').hidden
    state = next
    const running = state.phase === 'running'
    const viewing = running || !!state.server
    const busy = busyPhases.includes(state.phase)
    renderServers()
    element('service-status').textContent = state.server ? 'Connected' : (running ? state.message : `ArchiveBox • ${state.phase}`)
    element('service-panel').dataset.state = state.phase
    element('service-panel').hidden = viewing || settingsOpen
    element('settings-panel').hidden = !settingsOpen
    if (openingSettings) element('settings-panel').scrollTop = 0
    window.archivebox.setArchiveVisible(viewing && !settingsOpen && !element('scanner').open)
    element('service-message').textContent = state.message
    element('service-heading').textContent = ({ setup: 'Welcome to ArchiveBox', error: 'ArchiveBox needs your attention', stopped: 'ArchiveBox is stopped', connecting: 'Connecting to Docker', pulling: 'Downloading ArchiveBox', starting: 'Starting ArchiveBox', stopping: 'Stopping ArchiveBox' })[state.phase] || 'ArchiveBox'
    element('setup-form').hidden = !state.setupNeeded || busy
    element('start-service').hidden = !['error', 'stopped'].includes(state.phase) || state.setupNeeded
    element('start-service').textContent = state.phase === 'error' ? 'Try again' : 'Start ArchiveBox'
    document.querySelectorAll('[data-route]').forEach(button => {
        button.disabled = !viewing
        button.classList.toggle('is-active', viewing && !settingsOpen && button.dataset.route === route)
    })
    element('settings-button').classList.toggle('is-active', settingsOpen)
    element('settings-button').setAttribute('aria-pressed', String(settingsOpen))
    document.querySelectorAll('[data-action]').forEach(button => {
        button.disabled = busy && !['docker-help', 'open-data'].includes(button.dataset.action)
    })
    element('stop-service').disabled = busy || !running
    element('restart-service').disabled = busy || state.setupNeeded
    element('update-service').disabled = busy || state.setupNeeded
    element('settings-status').textContent = state.message
    element('settings-data').textContent = state.dataDir
    element('settings-image').textContent = state.image
    const networkKey = JSON.stringify(state.network)
    if (state.network && networkKey !== renderedNetwork) {
        element('network-any').checked = state.network.any
        selected = { ...state.network }
        element('network-bind-address').value = state.network.custom
        element('network-port').value = state.network.port
        element('network-base-url').value = state.network.baseURL
        renderedNetwork = networkKey
    }
    element('network-save').textContent = state.setupNeeded ? 'Save network settings' : 'Apply & restart'
    element('network-form').querySelectorAll('input, select, button').forEach(control => { control.disabled = busy || networkSaving })
    updateOptions()
    if ((wasRunning && !running) || !settingsOpen) {
        networkVersion++
        element('network-pairing').hidden = true
        element('guest-qr').close()
    }
    if (openingSettings || (running && !wasRunning)) void refreshNetwork()
    if (!running && wasRunning) element('network-results').replaceChildren()
    if (running && !wasRunning && !state.server) {
        if (settingsOpen) window.archivebox.navigate(normalizeRoute(route))
        else setArchiveRoute(route)
    }
}
const action = async (name, credentials) => {
    element('settings-error').textContent = ''
    try {
        renderState(await window.archivebox.action(name, credentials))
        if (name === 'copy-address') element('copy-address').textContent = 'Address copied'
    }
    catch (error) {
        element('settings-error').textContent = error.message
        element('service-message').textContent = error.message
    }
}
// Camera frames and saved QR images use the same decoder. Validate the link
// again in the main process before opening or saving any server.
const readQR = (source, width, height) => {
    const scale = Math.min(1, 1024 / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = width * scale
    canvas.height = height * scale
    const context = canvas.getContext('2d', { willReadFrequently: true })
    context.drawImage(source, 0, 0, canvas.width, canvas.height)
    const image = context.getImageData(0, 0, canvas.width, canvas.height)
    const link = window.jsQR(image.data, image.width, image.height)?.data
    if (link?.startsWith('archivebox://connect?')) return link
}
const scanServer = async () => {
    const scanner = element('scanner')
    const video = scanner.querySelector('video')
    const status = element('scanner-status')
    let timer
    let stopped = false
    const stop = stream => stream?.getTracks().forEach(track => track.stop())
    scanner.addEventListener('close', () => {
        stopped = true
        clearTimeout(timer)
        stop(video.srcObject)
        video.srcObject = null
        renderState(state)
    }, { once: true })
    status.textContent = 'Opening camera…'
    video.hidden = true
    scanner.showModal()
    window.archivebox.setArchiveVisible(false)
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
        // The user can cancel while the system permission prompt is open.
        if (stopped || !scanner.open) return stop(stream)
        video.srcObject = stream
        await video.play()
        video.hidden = false
        status.textContent = 'Point the camera at the QR code.'
        const scan = () => {
            if (stopped || !scanner.open) return
            const link = video.videoWidth && readQR(video, video.videoWidth, video.videoHeight)
            if (link) {
                scanner.close()
                void switchServer(link)
            } else timer = setTimeout(scan, 160)
        }
        scan()
    } catch {
        stop(video.srcObject)
        status.textContent = 'Camera unavailable. Open a QR image in Settings.'
    }
}
window.addEventListener('DOMContentLoaded', async () => {
    element('scan-server').addEventListener('click', scanServer)
    element('import-qr').addEventListener('click', () => element('qr-file').click())
    element('qr-file').addEventListener('change', async event => {
        const file = event.target.files[0]
        if (!file) return
        event.target.value = ''
        let image
        try {
            image = await window.createImageBitmap(file)
            const link = readQR(image, image.width, image.height)
            if (link) return switchServer(link)
        } catch { /* Show the same prompt for an unreadable image or code. */ }
        finally { image?.close() }
        serverError('Choose an image with an ArchiveBox server QR code.')
    })
    for (const name of ['minimize', 'maximize', 'close']) {
        element(`${name}-window`).addEventListener('click', () => window.archivebox.window[name]())
    }
    document.querySelectorAll('.menubar .menu-item').forEach(button => button.addEventListener('click', () => window.archivebox.openMenu(button.textContent)))
    document.querySelectorAll('[data-route]').forEach(button => button.addEventListener('click', () => setArchiveRoute(button.dataset.route)))
    document.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', () => void action(button.dataset.action)))
    element('settings-button').addEventListener('click', () => { settingsOpen = !settingsOpen; renderState(state) })
    element('close-settings').addEventListener('click', () => { settingsOpen = false; renderState(state) })
    element('setup-network-settings').addEventListener('click', () => { settingsOpen = true; renderState(state) })
    element('server-choice').addEventListener('change', event => {
        const origin = event.target.value
        if (origin !== 'add') return switchServer(origin)
        settingsOpen = true
        renderState(state)
        element('network-search').scrollIntoView({ block: 'center' })
        element('network-host').focus()
    })
    window.addEventListener('focus', refreshNetwork)
    element('network-qr').addEventListener('click', () => element('guest-qr').showModal())
    element('network-search').addEventListener('submit', async event => {
        event.preventDefault()
        const input = element('network-host').value.trim()
        if (input.startsWith('archivebox://')) return switchServer(input)
        const results = element('network-results')
        element('network-find').disabled = true
        results.textContent = 'Looking for servers…'
        try {
            const found = await window.archivebox.action('find-servers', input)
            results.textContent = found.length ? '' : 'No servers found. Enter a device name or the full server address.'
            for (const url of found) results.append(serverRow(url, new window.URL(url).origin))
        } catch { results.textContent = 'Enter a server name or address.' }
        finally { element('network-find').disabled = false }
    })
    element('network-any').addEventListener('change', updateOptions)
    for (const key of choices) {
        element('network-' + key).addEventListener('change', event => {
            if (element('network-any').checked) selected = {}
            element('network-any').checked = false
            selected[key] = event.target.checked
            updateOptions()
            if (key === 'custom' && selected.custom) element('network-bind-address').focus()
        })
    }
    element('network-advanced').addEventListener('invalid', () => { element('network-advanced').open = true }, true)
    element('network-form').addEventListener('submit', async event => {
        event.preventDefault()
        const settings = {
            any: element('network-any').checked,
            tailnet: !!selected.tailnet,
            lan: !!selected.lan,
            wan: !!selected.wan,
            custom: selected.custom ? element('network-bind-address').value : '',
            port: Number(element('network-port').value),
            baseURL: element('network-base-url').value,
        }
        networkSaving = true
        element('network-status').textContent = state.setupNeeded ? 'Saving network settings…' : 'Applying network settings and restarting…'
        renderState(state)
        try {
            const next = await window.archivebox.action('save-network', settings)
            renderState(next)
            element('network-status').textContent = 'Network settings saved.'
        } catch (error) { element('network-status').textContent = error.message }
        finally { networkSaving = false; renderState(state) }
    })
    element('setup-form').addEventListener('submit', event => {
        event.preventDefault()
        void action('start', { username: element('setup-username').value, email: element('setup-email').value, password: element('setup-password').value })
        element('setup-password').value = ''
    })
    const content = document.querySelector('.archive-content')
    new window.ResizeObserver(() => window.archivebox.setArchiveTop(content.getBoundingClientRect().top)).observe(content)
    window.archivebox.onServerError(serverError)
    window.archivebox.onConnect(link => void switchServer(link))
    window.archivebox.onState(renderState)
    window.archivebox.onNavigate(setArchiveRoute)
    renderState(await window.archivebox.getState())
})
