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
    if (state?.phase === 'running') {
        window.archivebox.navigate(route)
    }
    renderState(state)
}
const renderState = next => {
    if (!next) return
    const wasRunning = state?.phase === 'running'
    const openingSettings = settingsOpen && element('settings-panel').hidden
    state = next
    const running = state.phase === 'running'
    const busy = busyPhases.includes(state.phase)
    element('service-status').textContent = running ? state.message : `ArchiveBox • ${state.phase}`
    element('service-panel').dataset.state = state.phase
    element('service-panel').hidden = running || settingsOpen
    element('settings-panel').hidden = !settingsOpen
    if (openingSettings) element('settings-panel').scrollTop = 0
    window.archivebox.setArchiveVisible(running && !settingsOpen)
    element('service-message').textContent = state.message
    element('service-heading').textContent = ({ setup: 'Welcome to ArchiveBox', error: 'ArchiveBox needs your attention', stopped: 'ArchiveBox is stopped', connecting: 'Connecting to Docker', pulling: 'Downloading ArchiveBox', starting: 'Starting ArchiveBox', stopping: 'Stopping ArchiveBox' })[state.phase] || 'ArchiveBox'
    element('setup-form').hidden = !state.setupNeeded || busy
    element('start-service').hidden = !['error', 'stopped'].includes(state.phase) || state.setupNeeded
    element('start-service').textContent = state.phase === 'error' ? 'Try again' : 'Start ArchiveBox'
    document.querySelectorAll('[data-route]').forEach(button => {
        button.disabled = !running
        button.classList.toggle('is-active', running && !settingsOpen && button.dataset.route === route)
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
    if (running && !wasRunning) {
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
window.addEventListener('DOMContentLoaded', async () => {
    for (const name of ['minimize', 'maximize', 'close']) {
        element(`${name}-window`).addEventListener('click', () => window.archivebox.window[name]())
    }
    document.querySelectorAll('.menu-item').forEach(button => button.addEventListener('click', () => window.archivebox.openMenu(button.textContent)))
    document.querySelectorAll('[data-route]').forEach(button => button.addEventListener('click', () => setArchiveRoute(button.dataset.route)))
    document.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', () => void action(button.dataset.action)))
    element('settings-button').addEventListener('click', () => { settingsOpen = !settingsOpen; renderState(state) })
    element('close-settings').addEventListener('click', () => { settingsOpen = false; renderState(state) })
    element('setup-network-settings').addEventListener('click', () => { settingsOpen = true; renderState(state) })
    window.addEventListener('focus', refreshNetwork)
    element('network-qr').addEventListener('click', () => element('guest-qr').showModal())
    element('network-search').addEventListener('submit', async event => {
        event.preventDefault()
        const results = element('network-results')
        element('network-find').disabled = true
        results.textContent = 'Looking for servers…'
        try {
            const found = await window.archivebox.action('find-servers', element('network-host').value)
            results.textContent = found.length ? '' : 'No servers found. Enter a device name or the full server address.'
            for (const url of found) {
                const link = document.createElement('a')
                link.textContent = link.href = url
                link.target = '_blank'
                link.rel = 'noreferrer'
                results.append(link)
            }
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
    window.archivebox.onState(renderState)
    window.archivebox.onNavigate(setArchiveRoute)
    renderState(await window.archivebox.getState())
})
