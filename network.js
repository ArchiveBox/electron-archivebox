const fs = require('node:fs')
const os = require('node:os')
const dgram = require('node:dgram')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { BlockList, isIPv4, isIPv6, isIP } = require('node:net')
const multicastDNS = require('multicast-dns')
const QRCode = require('qrcode')

const service = '_archivebox._tcp.local'
const tailnetIPv4 = new BlockList()
tailnetIPv4.addSubnet('100.64.0.0', 10)
const privateIPv4 = new BlockList()
privateIPv4.addSubnet('10.0.0.0', 8)
privateIPv4.addSubnet('172.16.0.0', 12)
privateIPv4.addSubnet('192.168.0.0', 16)
const mac = process.platform === 'darwin'
const windows = process.platform === 'win32'
const platform = mac ? 'mac' : windows ? 'windows' : 'linux'
const windowsFolder = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale')
const appPaths = ['/Applications/Tailscale.app', path.join(os.homedir(), 'Applications/Tailscale.app')]
const clients = mac ? [...appPaths.map(dir => path.join(dir, 'Contents/MacOS/Tailscale')), '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']
    : windows ? [path.join(windowsFolder, 'tailscale.exe')] : ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/snap/bin/tailscale']

const tailscaleClient = () => clients.find(file => fs.existsSync(file))
// Public addressing alone cannot establish that inbound traffic is allowed.
// Only offer WAN when Linux reports an explicit, unrestricted input policy.
// Unknown policy (including no permission to read it) leaves WAN unavailable.
const reservedIPv4 = new BlockList()
for (const [prefix, bits] of [['0.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 3]]) reservedIPv4.addSubnet(prefix, bits)
const allowsInbound = async () => {
    if (process.platform !== 'linux') return false
    try {
        const { stdout } = await promisify(execFile)('nft', ['--json', 'list', 'ruleset'], { timeout: 1200 })
        const rules = JSON.parse(stdout).nftables.filter(({ chain, rule }) => ['ip', 'inet'].includes((chain || rule)?.family))
        const inputs = rules.filter(({ chain }) => chain?.hook === 'input')
        return inputs.length > 0 && inputs.every(({ chain }) => chain.policy === 'accept') && !rules.some(({ rule }) => rule)
    } catch { return false }
}

const networkInfo = async () => {
    const cli = tailscaleClient()
    const addresses = Object.entries(os.networkInterfaces()).flatMap(([name, interfaces]) =>
        interfaces.map(({ address, internal, scopeid }) => ({ name, address, internal, scopeid })))
    // Carrier NAT also uses 100.64/10. Offer the tailnet only when Tailscale
    // confirms this device's address and Docker can bind that local interface.
    let tailnet
    if (cli) {
        try {
            const { stdout } = await promisify(execFile)(cli, ['status', '--json', '--peers=false'], { windowsHide: true, timeout: 4000 })
            const status = JSON.parse(stdout)
            if (status.BackendState === 'Running') tailnet = addresses.find(item => isIPv4(item.address) && status.Self?.TailscaleIPs?.includes(item.address))
        } catch { /* Leave the setup link available if Tailscale isn't running. */ }
    }
    // Host-only VM bridges are private too, but phones cannot join them.
    const virtual = /^(?:bridge1\d\d|utun\d+|docker\d+|veth|virbr|vmnet|br-|vEthernet)/i
    const physical = addresses.filter(item => !item.internal && isIPv4(item.address) && !virtual.test(item.name))
    const lan = physical.filter(item => privateIPv4.check(item.address))
    const external = physical.filter(item => !privateIPv4.check(item.address) && !reservedIPv4.check(item.address))
    const wan = external.length && await allowsInbound() ? external : []
    return { platform, tailnet: tailnet?.address, lan, wan, addresses }
}

const parseAddresses = text => [...new Set(text.split(',').map(raw => {
    const ip = raw.trim()
    if (!isIP(ip) || ip.includes('%')) throw new Error('Enter comma-separated IPv4 or IPv6 addresses.')
    const address = isIPv6(ip) ? new URL(`http://[${ip}]/`).hostname.slice(1, -1) : ip
    if (['0.0.0.0', '::', '::ffff:0:0'].includes(address)) throw new Error('Choose specific interface addresses.')
    return address
}))]

// Keep settings independent of DHCP leases. Resolve them at launch and bind
// exactly those addresses, even when multiple networks share one port.
const bindings = (network, info) => {
    const selected = new Set(['127.0.0.1'])
    if (network.tailnet && info.tailnet) selected.add(info.tailnet)
    if (network.lan) for (const item of info.lan) selected.add(item.address)
    if (network.custom) for (const ip of parseAddresses(network.custom)) selected.add(ip)
    if (network.wan) for (const item of info.wan) selected.add(item.address)
    // An unplugged adapter must not prevent the local server from starting.
    return [...selected].map(address => info.addresses.find(item => item.address === address)).filter(Boolean)
}

const serverURL = (address, port) => `http://${isIPv6(address) ? '[' + address + ']' : address}:${port}/`

const isArchiveBox = async url => {
    try {
        // Liveness runs independently of the collection and returns ArchiveBox's
        // identity without building a full OpenAPI schema on each discovered host.
        const response = await fetch(url + 'health/', { method: 'HEAD', redirect: 'error', credentials: 'omit', signal: globalThis.AbortSignal.timeout(4000) })
        return response.ok && response.headers.get('X-ArchiveBox-Health') === 'OK'
    } catch { return false }
}

// ArchiveBox scopes the CSRF cookie name to a collection. Compare that
// suffix only on edits to saved address sets. The value stays out of the
// browser session, and a redirect cannot vouch for a different origin.
const collectionID = async origin => {
    const response = await fetch(origin + '/admin/login/', {
        method: 'HEAD', redirect: 'error', credentials: 'omit', signal: globalThis.AbortSignal.timeout(4000),
    })
    if (response.ok) {
        for (const cookie of response.headers.getSetCookie()) {
            const id = /^archivebox_csrftoken_([a-f0-9]{8})=/.exec(cookie)?.[1]
            if (id) return id
        }
    }
    throw new Error('Could not identify the ArchiveBox collection.')
}

const serverOrigins = values => {
    if (!values.length || values.length > 32) throw new Error('Invalid ArchiveBox addresses.')
    return [...new Set(values.map(value => {
        const url = new URL(value)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.hash || url.search) throw new Error('Use an HTTP or HTTPS server address.')
        return url.origin
    }))]
}

const connectionAddresses = text => {
    const link = new URL(text)
    if (link.protocol !== 'archivebox:' || link.host !== 'connect' || link.username || link.password ||
        !['', '/'].includes(link.pathname) || link.hash || [...link.searchParams.keys()].some(key => key !== 'server')) {
        throw new Error('Scan an ArchiveBox server QR code.')
    }
    return serverOrigins(link.searchParams.getAll('server'))
}

const connectionQR = urls => {
    const link = 'archivebox://connect?' + serverOrigins(urls).map(origin => 'server=' + encodeURIComponent(origin + '/')).join('&')
    return QRCode.toDataURL(link, { width: 416 })
}
const pairing = async (active, port, baseURL = '') => {
    // One connection link per archive. Prefer private IPv4, then the remaining
    // reachable interfaces. No credentials or loopback addresses go to peers.
    const priority = ({ address }) => isIPv4(address) && privateIPv4.check(address) ? 0 : 1
    const peers = active.filter(item => !item.internal).sort((a, b) => priority(a) - priority(b))
    const reachable = await Promise.all(peers.map(async ({ address }) => {
        const url = serverURL(address, port)
        return await isArchiveBox(url) ? url : undefined
    }))
    const urls = [...new Set(reachable.filter(Boolean))]
    if (baseURL) {
        const host = new URL(baseURL).hostname
        if (!/^(?:127\.|\[::1\]$)|(?:^|\.)localhost$/i.test(host) && !urls.includes(baseURL + '/')) urls.push(baseURL + '/')
    }
    return { urls, qr: urls.length ? await connectionQR(urls) : undefined }
}

// multicast-dns can announce on the default route if selecting its outgoing
// interface fails. Join explicitly and send only after both operations succeed.
const bonjour = ({ address, name, scopeid }, ready) => {
    const ipv6 = isIPv6(address)
    const type = ipv6 ? 'udp6' : 'udp4'
    const ip = ipv6 ? 'ff02::fb' : '224.0.0.251'
    const iface = ipv6 ? '::%' + (scopeid || name) : address
    const socket = dgram.createSocket({ type, reuseAddr: true })
    const dns = multicastDNS({ socket, type, ip, interface: iface, bind: ipv6 ? '::' : '0.0.0.0', multicast: false })
    dns.on('error', error => console.warn('Bonjour:', error.message))
    dns.once('ready', () => {
        try {
            socket.setMulticastInterface(iface)
            socket.addMembership(ip, iface)
            socket.setMulticastTTL(255)
        } catch (error) {
            console.warn('Bonjour:', error.message)
            return
        }
        ready(dns)
    })
    return dns
}

const advertise = (item, port) => {
    const { address } = item
    const host = `archivebox-${address.replace(/[.:]/g, '-')}.local`
    const name = `ArchiveBox (${host.split('.')[0]}).${service}`
    const records = [
        { name: service, type: 'PTR', data: name },
        { name, type: 'SRV', flush: true, data: { port, target: host, priority: 0, weight: 0 } },
        { name, type: 'TXT', flush: true, data: [Buffer.from(`url=${serverURL(address, port)}`)] },
        { name: host, type: isIPv6(address) ? 'AAAA' : 'A', flush: true, data: address },
    ]
    const send = (ttl, done) => dns.respond(records.map(record => ({ ...record, ttl })), done)
    let joined = false
    const dns = bonjour(item, () => {
        joined = true
        send(120)
        dns.on('query', ({ questions }) => {
            if (questions.some(q => records.some(r => q.name.toLowerCase() === r.name.toLowerCase() && (q.type === r.type || q.type === 'ANY')))) send(120)
        })
    })
    return () => joined ? send(0, () => dns.destroy()) : dns.destroy()
}

const findServers = async (input, network) => {
    const candidates = new Map()
    const check = url => {
        if (!candidates.has(url) && candidates.size < 24) candidates.set(url, isArchiveBox(url))
    }
    if (input) {
        if (isIPv6(input)) input = '[' + input + ']'
        const url = new URL(input.includes('://') ? input : 'http://' + input)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Enter a server name or address.')
        if (!input.includes('://') && !url.port) url.port = '5797'
        return await isArchiveBox(url.href) ? [url.href] : []
    }
    // Discovery must also work on a device that isn't sharing its own archive.
    const info = await networkInfo()
    const local = bindings({ ...network, tailnet: true, lan: true, wan: false }, info)
    const listeners = local.filter(item => !item.internal && !info.wan.includes(item)).map(item => bonjour(item, dns => {
        dns.on('response', ({ answers, additionals }, sender) => {
            // Check the sender, never a destination supplied via an arbitrary TXT record.
            const ip = sender.address
            if (isIPv4(ip) ? !(privateIPv4.check(ip) || tailnetIPv4.check(ip)) : !/^f[cd]/i.test(ip)) return
            for (const record of [...answers, ...additionals]) {
                if (record.type === 'SRV' && record.ttl && record.name.toLowerCase().endsWith('.' + service) && record.data.port) {
                    check(serverURL(ip, record.data.port))
                }
            }
        })
        dns.query(service, 'PTR')
    }))
    if (listeners.length) await new Promise(resolve => setTimeout(resolve, 1800))
    for (const dns of listeners) dns.destroy()
    const found = await Promise.all([...candidates].map(async ([url, valid]) => await valid ? url : null))
    return found.filter(Boolean)
}

module.exports = { collectionID, connectionQR, serverOrigins, connectionAddresses, isArchiveBox, networkInfo, parseAddresses, bindings, serverURL, pairing, advertise, findServers, tailscaleClient }
