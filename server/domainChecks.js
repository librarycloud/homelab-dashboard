import { whoisDomain } from 'whoiser'
import { query } from './db.js'

// Known registrar and DNS provider mappings to auto-fill URLs
export const defaultRegistrars = [
  { keywords: ['cloudflare'], url: 'https://dash.cloudflare.com/' },
  { keywords: ['aliyun', 'alibaba'], url: 'https://dc.console.aliyun.com/' },
  { keywords: ['tencent', 'dnspod'], url: 'https://console.cloud.tencent.com/domain' },
  { keywords: ['namesilo'], url: 'https://www.namesilo.com/account_domains.php' },
  { keywords: ['godaddy'], url: 'https://dcc.godaddy.com/domains' },
  { keywords: ['namecheap'], url: 'https://ap.www.namecheap.com/domains/list' },
  { keywords: ['gandi'], url: 'https://admin.gandi.net/domain' },
  { keywords: ['chengdu west', 'west.cn', 'west263'], url: 'https://www.west.cn/manager/domain/' },
  { keywords: ['huawei'], url: 'https://console.huaweicloud.com/domain/' }
]

export const defaultDnsProviders = [
  { keywords: ['cloudflare'], url: 'https://dash.cloudflare.com/' },
  { keywords: ['alidns', 'aliyun'], url: 'https://dns.console.aliyun.com/' },
  { keywords: ['dnspod', 'tencent'], url: 'https://console.cloud.tencent.com/cns' },
  { keywords: ['huaweicloud'], url: 'https://console.huaweicloud.com/dns/' }
]

let cachedDicts = null

export async function getDicts() {
  if (cachedDicts) return cachedDicts
  const rows = await query("SELECT setting_key, setting_value FROM `settings` WHERE setting_key IN ('domain_registrars', 'domain_dns_providers')")
  const values = Object.fromEntries(rows.map((row) => {
    try {
      return [row.setting_key, JSON.parse(row.setting_value)]
    } catch {
      return [row.setting_key, null]
    }
  }))
  
  cachedDicts = {
    registrars: values.domain_registrars || defaultRegistrars,
    dnsProviders: values.domain_dns_providers || defaultDnsProviders
  }
  return cachedDicts
}

export async function saveDicts(registrars, dnsProviders) {
  await query(
    "INSERT INTO `settings` (setting_key, setting_value) VALUES ('domain_registrars', ?), ('domain_dns_providers', ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)",
    [JSON.stringify(registrars), JSON.stringify(dnsProviders)]
  )
  cachedDicts = { registrars, dnsProviders }
}

function findUrl(name, dict) {
  if (!name || !Array.isArray(dict)) return null
  const lowerName = name.toLowerCase()
  for (const item of dict) {
    if (!Array.isArray(item?.keywords)) continue
    if (item.keywords.some((k) => {
      const kw = String(k || '').trim().toLowerCase()
      return kw && lowerName.includes(kw)
    })) {
      return item.url || null
    }
  }
  return null
}

// Fallback WHOIS servers for common TLDs in case IANA auto-discovery fails
const fallbackTldServers = {
  uk: 'whois.nic.uk',
  cn: 'whois.cnnic.cn',
  cc: 'whois.nic.cc',
  co: 'whois.nic.co',
  me: 'whois.nic.me',
  tv: 'whois.nic.tv',
  io: 'whois.nic.io',
  xyz: 'whois.nic.xyz',
  top: 'whois.nic.top',
  vip: 'whois.nic.vip',
  club: 'whois.nic.club',
  shop: 'whois.nic.shop',
  site: 'whois.nic.site',
  icu: 'whois.nic.icu',
  cfd: 'whois.nic.cfd',
  cyou: 'whois.nic.cyou',
  sbs: 'whois.nic.sbs',
  de: 'whois.denic.de',
  hk: 'whois.hkirc.hk'
}

const directRdapEndpoints = {
  ch: 'https://rdap.nic.ch',
  li: 'https://rdap.nic.ch',
  shop: 'https://rdap.gmoregistry.net/rdap',
  dev: 'https://pubapi.registry.google/rdap',
  app: 'https://pubapi.registry.google/rdap',
  page: 'https://pubapi.registry.google/rdap',
  new: 'https://pubapi.registry.google/rdap',
  day: 'https://pubapi.registry.google/rdap',
  foo: 'https://pubapi.registry.google/rdap',
  how: 'https://pubapi.registry.google/rdap',
  soy: 'https://pubapi.registry.google/rdap',
  zip: 'https://pubapi.registry.google/rdap',
  mov: 'https://pubapi.registry.google/rdap',
  dad: 'https://pubapi.registry.google/rdap',
  esq: 'https://pubapi.registry.google/rdap',
  prof: 'https://pubapi.registry.google/rdap',
  phd: 'https://pubapi.registry.google/rdap',
  nexus: 'https://pubapi.registry.google/rdap',
  meme: 'https://pubapi.registry.google/rdap',
  ing: 'https://pubapi.registry.google/rdap',
  boo: 'https://pubapi.registry.google/rdap',
  rsvp: 'https://pubapi.registry.google/rdap',
  channel: 'https://pubapi.registry.google/rdap'
}

let cachedRdapBootstrap = null
let cachedRdapBootstrapAt = 0

async function getRdapBaseUrl(tld) {
  if (directRdapEndpoints[tld]) return directRdapEndpoints[tld]

  const now = Date.now()
  if (!cachedRdapBootstrap || now - cachedRdapBootstrapAt > 24 * 60 * 60 * 1000) {
    try {
      const res = await fetch('https://data.iana.org/rdap/dns.json', {
        signal: AbortSignal.timeout(8000)
      })
      if (res.ok) {
        const json = await res.json()
        const map = new Map()
        for (const [tlds, urls] of json.services || []) {
          if (!Array.isArray(tlds) || !Array.isArray(urls) || !urls[0]) continue
          const baseUrl = String(urls[0]).replace(/\/+$/, '')
          for (const entry of tlds) {
            map.set(String(entry).toLowerCase(), baseUrl)
          }
        }
        cachedRdapBootstrap = map
        cachedRdapBootstrapAt = now
      }
    } catch {
      // Ignore bootstrap fetch failure and fall back to existing cache if any
    }
  }

  return cachedRdapBootstrap?.get(tld) || null
}

function parseWhoisDate(rawDate) {
  if (!rawDate) return null
  const str = String(rawDate).trim()
  // Handle DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY formats (used by .hk, etc.)
  const dmyMatch = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:\s+.*)?$/)
  if (dmyMatch) {
    let [, day, month, year] = dmyMatch
    if (Number(month) > 12 && Number(day) <= 12) {
      ;[day, month] = [month, day]
    }
    const d = new Date(`${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T00:00:00Z`)
    if (!isNaN(d)) return d
  }
  const d = new Date(str)
  return isNaN(d) ? null : d
}

function normalizeNameservers(list) {
  const cleaned = list
    .map((ns) => String(ns || '').trim().replace(/\.+$/, '').toLowerCase())
    .filter(Boolean)
  const unique = [...new Set(cleaned)]
  return unique.length > 0 ? unique.join(', ') : null
}

async function fetchRdapInfo(domainName, tld) {
  const rdapBaseUrl = await getRdapBaseUrl(tld)
  if (!rdapBaseUrl) return {}

  try {
    const res = await fetch(`${rdapBaseUrl}/domain/${encodeURIComponent(domainName)}`, {
      signal: AbortSignal.timeout(10000),
      headers: { Accept: 'application/rdap+json, application/json' }
    })
    if (!res.ok) return {}
    const json = await res.json()

    let registrarName = null
    const registrarEntity = json.entities?.find((e) => e.roles?.includes('registrar'))
    if (registrarEntity) {
      const vcard = registrarEntity.vcardArray?.[1]
      let org = vcard?.find((v) => v[0] === 'org')?.[3]
      if (!org) org = vcard?.find((v) => v[0] === 'fn')?.[3]
      if (Array.isArray(org)) org = org.filter(Boolean).join(' ')
      if (org) registrarName = String(org).trim() || null
    }

    const dnsProviderName = Array.isArray(json.nameservers) && json.nameservers.length > 0
      ? normalizeNameservers(json.nameservers.map((ns) => ns.ldhName))
      : null

    const expirationEvent = json.events?.find((e) => e.eventAction === 'expiration')
    const expirationDate = expirationEvent?.eventDate ? parseWhoisDate(expirationEvent.eventDate) : null

    return { expirationDate, registrarName, dnsProviderName }
  } catch {
    return {}
  }
}

export async function fetchDomainInfo(domainName) {
  try {
    const normalizedDomain = String(domainName || '').trim().toLowerCase()
    const tld = normalizedDomain.split('.').pop()
    let expirationDate = null
    let registrarName = null
    let dnsProviderName = null

    // Some registries have retired WHOIS or block port 43, we must use RDAP directly
    if (directRdapEndpoints[tld]) {
      const rdap = await fetchRdapInfo(normalizedDomain, tld)
      expirationDate = rdap.expirationDate || null
      registrarName = rdap.registrarName || null
      dnsProviderName = rdap.dnsProviderName || null
    } else {
      let domainWhois = null
      try {
        const options = {}
        if (fallbackTldServers[tld]) {
          options.host = fallbackTldServers[tld]
        }
        domainWhois = await whoisDomain(normalizedDomain, options)
      } catch (whoisError) {
        console.warn(`WHOIS lookup failed for ${normalizedDomain}, trying RDAP fallback:`, whoisError.message)
      }

      // whoiser returns data by whois server. Merge valid values without overwriting with empty/null fields.
      if (domainWhois && typeof domainWhois === 'object') {
        for (const serverName in domainWhois) {
          const serverData = domainWhois[serverName]
          if (!serverData) continue

          const rawExpiry = serverData['Expiry Date']
            || serverData['Registry Expiry Date']
            || serverData['Registrar Registration Expiration Date']
          const parsedExpiry = parseWhoisDate(rawExpiry)
          if (parsedExpiry) {
            expirationDate = parsedExpiry
          }

          if (serverData['Registrar']) {
            // Strip out trailing brackets, e.g. "Cloudflare, Inc. [Tag = CLOUDFLARE]" -> "Cloudflare, Inc."
            const cleanedRegistrar = String(serverData['Registrar']).replace(/\s*\[.*?\]/g, '').replace(/\s*\(.*?\)/g, '').trim()
            if (cleanedRegistrar) {
              registrarName = cleanedRegistrar
            }
          }

          if (serverData['Name Server']) {
            // Name servers can be a string or an array
            const ns = Array.isArray(serverData['Name Server']) ? serverData['Name Server'] : String(serverData['Name Server']).split('\n')
            const normalizedNs = normalizeNameservers(ns)
            if (normalizedNs) {
              dnsProviderName = normalizedNs
            }
          }

          // Fallback parsing for .hk and others that list Name Servers without a standard label
          if (!dnsProviderName && serverData.text) {
            const textLines = Array.isArray(serverData.text) ? serverData.text : String(serverData.text).split('\n')
            const nsList = []
            let capturing = false
            for (const line of textLines) {
              const l = line.trim()
              if (l.toLowerCase() === 'cdn variant / punycode' || l.toLowerCase() === 'name servers:' || l.toLowerCase() === 'name servers information:') {
                capturing = true
                continue
              }
              if (capturing) {
                if (l === '' || l.toLowerCase() === 'unsigned') continue
                if (l.startsWith('-')) break // End of section
                const candidate = l.replace(/\.+$/, '')
                if (/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(candidate)) {
                  nsList.push(candidate)
                } else {
                  break // If we encounter non-domain text, stop capturing
                }
              }
            }
            const normalizedNs = normalizeNameservers(nsList)
            if (normalizedNs) {
              dnsProviderName = normalizedNs
            }
          }
        }
      }

      // Automatic RDAP fallback if WHOIS failed or returned incomplete registration data
      if (!expirationDate || !registrarName || !dnsProviderName) {
        const rdap = await fetchRdapInfo(normalizedDomain, tld)
        if (!expirationDate && rdap.expirationDate) expirationDate = rdap.expirationDate
        if (!registrarName && rdap.registrarName) registrarName = rdap.registrarName
        if (!dnsProviderName && rdap.dnsProviderName) dnsProviderName = rdap.dnsProviderName
      }
    }

    const result = {
      last_check_at: new Date()
    }

    const dicts = await getDicts().catch(() => ({
      registrars: defaultRegistrars,
      dnsProviders: defaultDnsProviders
    }))

    if (expirationDate && !isNaN(expirationDate)) result.expiration_date = expirationDate
    if (registrarName) {
      result.registrar_name = String(registrarName).slice(0, 255)
      const url = findUrl(registrarName, dicts.registrars)
      if (url) result.registrar_url = String(url).slice(0, 500)
    }
    if (dnsProviderName) {
      result.dns_provider_name = String(dnsProviderName).slice(0, 500)
      const url = findUrl(dnsProviderName, dicts.dnsProviders)
      if (url) result.dns_provider_url = String(url).slice(0, 500)
    }

    return result
  } catch (error) {
    console.error(`Failed to fetch WHOIS for ${domainName}:`, error.message)
    return { last_check_at: new Date() } // Still update last_check_at on failure
  }
}

export async function refreshDomainInfo(domain) {
  const update = await fetchDomainInfo(domain.domain_name)
  return update
}
