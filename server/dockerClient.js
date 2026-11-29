import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { access } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const dockerTimeoutMs = Math.min(Math.max(Number(process.env.DOCKER_TIMEOUT_MS || 8000), 2000), 30000)
const registryTimeoutMs = Math.min(Math.max(Number(process.env.DOCKER_REGISTRY_TIMEOUT_MS || 12000), 3000), 30000)

const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/
const FLOATING_TAGS = new Set(['latest', 'main', 'master', 'dev', 'develop', 'edge', 'nightly', 'stable', 'lts', 'alpine', 'slim', 'bullseye', 'bookworm', 'trixie'])

const MANIFEST_ACCEPT_HEADERS = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json'
].join(', ')

function createDockerError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function validateContainerRef(containerName) {
  const ref = String(containerName || '').trim()
  if (!ref || !CONTAINER_NAME_RE.test(ref)) {
    throw createDockerError('INVALID_CONTAINER_NAME', 'Docker 容器名称格式无效')
  }
  return ref
}

async function resolveDockerEndpoint() {
  const dockerHost = process.env.DOCKER_HOST?.trim()
  if (dockerHost) {
    if (dockerHost.startsWith('unix://')) {
      const socketPath = dockerHost.slice('unix://'.length)
      return { type: 'unix', socketPath }
    }
    try {
      const parsed = new URL(dockerHost.startsWith('tcp://') ? `http://${dockerHost.slice(6)}` : dockerHost)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return {
          type: parsed.protocol === 'https:' ? 'https' : 'http',
          host: parsed.hostname,
          port: Number(parsed.port || (parsed.protocol === 'https:' ? 2376 : 2375))
        }
      }
    } catch {
      throw createDockerError('DOCKER_UNAVAILABLE', 'DOCKER_HOST 配置格式无效')
    }
  }

  const home = os.homedir()
  const candidates = [
    '/var/run/docker.sock',
    '/run/docker.sock',
    path.join(home, '.docker/run/docker.sock'),
    path.join(home, '.orbstack/run/docker.sock')
  ]

  let permissionDenied = false
  for (const socketPath of candidates) {
    try {
      await access(socketPath, fsConstants.R_OK | fsConstants.W_OK)
      return { type: 'unix', socketPath }
    } catch (error) {
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        permissionDenied = true
      }
    }
  }

  if (permissionDenied) {
    throw createDockerError('DOCKER_PERMISSION_DENIED', '无权限访问 Docker Socket，请将运行用户加入 docker 用户组')
  }

  return null
}

function requestDockerEngine(endpoint, pathname, timeoutMs = dockerTimeoutMs) {
  return new Promise((resolve, reject) => {
    const client = endpoint.type === 'https' ? https : http
    const options = {
      path: pathname,
      method: 'GET',
      timeout: timeoutMs,
      headers: { Accept: 'application/json' }
    }

    if (endpoint.type === 'unix') {
      options.socketPath = endpoint.socketPath
    } else {
      options.hostname = endpoint.host
      options.port = endpoint.port
    }

    const req = client.request(options, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        let parsed = null
        try {
          parsed = body ? JSON.parse(body) : null
        } catch {
          parsed = null
        }

        if (res.statusCode >= 200 && res.statusCode < 300) {
          return resolve(parsed)
        }
        if (res.statusCode === 404) {
          return reject(createDockerError('DOCKER_NOT_FOUND', parsed?.message || 'Docker 资源不存在'))
        }
        reject(createDockerError('DOCKER_API_ERROR', parsed?.message || `Docker API 返回 HTTP ${res.statusCode}`))
      })
    })

    req.on('timeout', () => {
      req.destroy()
      reject(createDockerError('DOCKER_TIMEOUT', '连接 Docker 引擎超时'))
    })

    req.on('error', (error) => {
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        reject(createDockerError('DOCKER_PERMISSION_DENIED', '无权限访问 Docker 引擎'))
      } else if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        reject(createDockerError('DOCKER_UNAVAILABLE', '无法连接 Docker 引擎'))
      } else {
        reject(createDockerError('DOCKER_UNAVAILABLE', error.message || 'Docker 请求失败'))
      }
    })

    req.end()
  })
}

async function execDockerCli(args, timeoutMs = dockerTimeoutMs) {
  try {
    const { stdout } = await execFileAsync('docker', args, { timeout: timeoutMs })
    return stdout
  } catch (error) {
    const stderr = String(error.stderr || error.message || '')
    if (error.code === 'ENOENT') {
      throw createDockerError('DOCKER_UNAVAILABLE', '服务器未连接 Docker Socket 且未安装 docker CLI')
    }
    if (/permission denied/i.test(stderr)) {
      throw createDockerError('DOCKER_PERMISSION_DENIED', '无权限访问 Docker 守护进程')
    }
    if (/no such (container|object|image)/i.test(stderr)) {
      throw createDockerError('DOCKER_NOT_FOUND', stderr.trim() || 'Docker 资源不存在')
    }
    if (/cannot connect to the docker daemon|is the docker daemon running/i.test(stderr)) {
      throw createDockerError('DOCKER_UNAVAILABLE', 'Docker 守护进程未运行或无法连接')
    }
    if (error.killed || error.signal === 'SIGTERM') {
      throw createDockerError('DOCKER_TIMEOUT', '执行 Docker 命令超时')
    }
    throw createDockerError('DOCKER_API_ERROR', stderr.trim() || 'Docker 命令执行失败')
  }
}

export function mapContainerState(state = {}) {
  const statusStr = String(state.Status || '').toLowerCase()
  const running = Boolean(state.Running)
  const restarting = Boolean(state.Restarting)
  const paused = Boolean(state.Paused) || statusStr === 'paused'
  const dead = Boolean(state.Dead) || statusStr === 'dead'
  const oomKilled = Boolean(state.OOMKilled)
  const exitCode = Number(state.ExitCode ?? 0)
  const rawHealth = state.Health?.Status ? String(state.Health.Status).toLowerCase() : null
  const restartCount = Number(state.RestartCount || 0)

  let dockerStatus = 0
  if (rawHealth === 'unhealthy' || restarting || dead || oomKilled) {
    dockerStatus = 4
  } else if (running) {
    dockerStatus = 1
  } else if (statusStr === 'created' || paused) {
    dockerStatus = 2
  } else if (statusStr === 'exited' || statusStr === 'removing') {
    dockerStatus = 3
  } else {
    dockerStatus = 4
  }

  let healthLabel = rawHealth
  if (!healthLabel) {
    if (oomKilled) healthLabel = 'oom_killed'
    else if (restarting) healthLabel = 'restarting'
    else if (paused) healthLabel = 'paused'
    else if (dead) healthLabel = 'dead'
    else if (statusStr === 'exited' && exitCode !== 0) healthLabel = `exited (${exitCode})`
  }

  return {
    docker_status: dockerStatus,
    docker_health: healthLabel ? healthLabel.slice(0, 30) : null,
    docker_restart_count: Number.isFinite(restartCount) && restartCount >= 0 ? restartCount : 0,
    running,
    restarting,
    paused,
    dead,
    oomKilled,
    exitCode,
    statusText: statusStr
  }
}

export async function inspectContainer(containerName) {
  const ref = validateContainerRef(containerName)
  const endpoint = await resolveDockerEndpoint()

  let data
  try {
    if (endpoint) {
      data = await requestDockerEngine(endpoint, `/containers/${encodeURIComponent(ref)}/json`)
    } else {
      const stdout = await execDockerCli(['inspect', ref, '--format', '{{json .}}'])
      data = JSON.parse(stdout)
    }
  } catch (error) {
    if (error.code === 'DOCKER_NOT_FOUND') {
      throw createDockerError('CONTAINER_NOT_FOUND', `未找到名为 "${ref}" 的容器`)
    }
    throw error
  }

  const stateInfo = mapContainerState(data?.State || {})
  return {
    ...stateInfo,
    id: data?.Id || '',
    name: String(data?.Name || ref).replace(/^\//, ''),
    imageName: String(data?.Config?.Image || '').trim(),
    imageId: String(data?.Image || '').trim(),
    labels: data?.Config?.Labels || {}
  }
}

export async function inspectImage(imageRef) {
  const ref = String(imageRef || '').trim()
  if (!ref) throw createDockerError('IMAGE_NOT_FOUND', '未指定镜像名称')
  const endpoint = await resolveDockerEndpoint()

  let data
  try {
    if (endpoint) {
      data = await requestDockerEngine(endpoint, `/images/${encodeURIComponent(ref)}/json`)
    } else {
      const stdout = await execDockerCli(['image', 'inspect', ref, '--format', '{{json .}}'])
      data = JSON.parse(stdout)
    }
  } catch (error) {
    if (error.code === 'DOCKER_NOT_FOUND') {
      throw createDockerError('IMAGE_NOT_FOUND', `本地未找到镜像 "${ref}"`)
    }
    throw error
  }

  return {
    id: String(data?.Id || ''),
    repoTags: Array.isArray(data?.RepoTags) ? data.RepoTags : [],
    repoDigests: Array.isArray(data?.RepoDigests) ? data.RepoDigests : [],
    os: String(data?.Os || 'linux').toLowerCase(),
    architecture: String(data?.Architecture || 'amd64').toLowerCase(),
    variant: String(data?.Variant || '').toLowerCase(),
    labels: data?.Config?.Labels || {}
  }
}

export async function listContainers() {
  const endpoint = await resolveDockerEndpoint()
  if (endpoint) {
    const rows = await requestDockerEngine(endpoint, '/containers/json?all=1')
    if (!Array.isArray(rows)) return []
    return rows.map((row) => {
      const name = String(row.Names?.[0] || row.Id?.slice(0, 12) || '').replace(/^\//, '')
      const state = String(row.State || '').toLowerCase()
      const status = String(row.Status || '')
      const healthMatch = status.match(/\((healthy|unhealthy|starting)\)/i)
      const mapped = mapContainerState({
        Status: state,
        Running: state === 'running',
        Restarting: state === 'restarting',
        Paused: state === 'paused',
        Dead: state === 'dead',
        Health: healthMatch ? { Status: healthMatch[1].toLowerCase() } : undefined
      })
      return {
        id: String(row.Id || '').slice(0, 12),
        name,
        image: String(row.Image || ''),
        imageId: String(row.ImageID || ''),
        state,
        statusDetail: status,
        docker_status: mapped.docker_status,
        docker_health: mapped.docker_health
      }
    }).sort((a, b) => a.name.localeCompare(b.name))
  }

  const stdout = await execDockerCli(['ps', '-a', '--format', '{{json .}}'])
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return lines.map((line) => {
    const row = JSON.parse(line)
    const state = String(row.State || '').toLowerCase()
    const status = String(row.Status || '')
    const healthMatch = status.match(/\((healthy|unhealthy|starting)\)/i)
    const mapped = mapContainerState({
      Status: state,
      Running: state === 'running',
      Restarting: state === 'restarting',
      Paused: state === 'paused',
      Dead: state === 'dead',
      Health: healthMatch ? { Status: healthMatch[1].toLowerCase() } : undefined
    })
    return {
      id: String(row.ID || '').slice(0, 12),
      name: String(row.Names || '').replace(/^\//, ''),
      image: String(row.Image || ''),
      imageId: '',
      state,
      statusDetail: status,
      docker_status: mapped.docker_status,
      docker_health: mapped.docker_health
    }
  }).sort((a, b) => a.name.localeCompare(b.name))
}

export function parseImageReference(imageInput) {
  let raw = String(imageInput || '').trim()
  if (!raw) return null

  let digest = null
  const atIndex = raw.indexOf('@')
  if (atIndex !== -1) {
    digest = raw.slice(atIndex + 1)
    raw = raw.slice(0, atIndex)
  }

  let tag = 'latest'
  const lastSlash = raw.lastIndexOf('/')
  const lastColon = raw.lastIndexOf(':')
  if (lastColon > lastSlash) {
    tag = raw.slice(lastColon + 1) || 'latest'
    raw = raw.slice(0, lastColon)
  }

  const segments = raw.split('/').filter(Boolean)
  let registry = 'registry-1.docker.io'
  let repository

  if (segments.length === 1) {
    repository = `library/${segments[0]}`
  } else if (segments[0].includes('.') || segments[0].includes(':') || segments[0] === 'localhost') {
    const host = segments[0].toLowerCase()
    registry = (host === 'docker.io' || host === 'index.docker.io') ? 'registry-1.docker.io' : host
    const rest = segments.slice(1).join('/')
    repository = registry === 'registry-1.docker.io' && !rest.includes('/') ? `library/${rest}` : rest
  } else {
    repository = segments.join('/')
  }

  if (!/^[a-z0-9.-]+(?::\d+)?$/i.test(registry) || !/^[a-z0-9._/-]+$/i.test(repository) || !/^[a-zA-Z0-9_.-]+$/.test(tag)) {
    return null
  }

  return { registry, repository, tag, digest }
}

function resolveRegistryBaseUrl(registry) {
  if (registry === 'registry-1.docker.io') {
    const mirror = process.env.DOCKER_REGISTRY_MIRROR?.trim()
    if (mirror) {
      const normalized = /^https?:\/\//i.test(mirror) ? mirror : `https://${mirror}`
      try {
        const parsed = new URL(normalized)
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          return parsed.origin
        }
      } catch {
        // Fallback to official registry when mirror URL is invalid
      }
    }
  }
  const protocol = registry.startsWith('localhost:') || registry === 'localhost' ? 'http' : 'https'
  return `${protocol}://${registry}`
}

function parseBearerChallenge(headerValue = '') {
  if (!/^Bearer\s+/i.test(headerValue)) return null
  const params = {}
  const regex = /([a-zA-Z0-9_]+)="([^"]*)"/g
  let match
  while ((match = regex.exec(headerValue)) !== null) {
    params[match[1].toLowerCase()] = match[2]
  }
  if (!params.realm) return null
  try {
    const realmUrl = new URL(params.realm)
    const isLocalhost = realmUrl.hostname === 'localhost' || realmUrl.hostname === '127.0.0.1'
    if (realmUrl.protocol !== 'https:' && !(isLocalhost && realmUrl.protocol === 'http:')) return null
    if (params.service) realmUrl.searchParams.set('service', params.service)
    if (params.scope) realmUrl.searchParams.set('scope', params.scope)
    return realmUrl.toString()
  } catch {
    return null
  }
}

async function fetchRegistryToken(wwwAuthenticate) {
  const tokenUrl = parseBearerChallenge(wwwAuthenticate)
  if (!tokenUrl) return null
  const response = await fetch(tokenUrl, {
    headers: { Accept: 'application/json', 'User-Agent': 'homelab-dashboard' },
    signal: AbortSignal.timeout(registryTimeoutMs)
  })
  if (!response.ok) return null
  const data = await response.json().catch(() => null)
  return data?.token || data?.access_token || null
}

async function registryRequest(baseUrl, pathname, { method = 'HEAD', token = null } = {}) {
  const headers = {
    Accept: MANIFEST_ACCEPT_HEADERS,
    'User-Agent': 'homelab-dashboard'
  }
  if (token) headers.Authorization = `Bearer ${token}`

  const url = `${baseUrl}${pathname}`
  let response = await fetch(url, {
    method,
    headers,
    signal: AbortSignal.timeout(registryTimeoutMs)
  })

  if (response.status === 401 && !token) {
    const challenge = response.headers.get('www-authenticate')
    const newToken = challenge ? await fetchRegistryToken(challenge) : null
    if (newToken) {
      response = await fetch(url, {
        method,
        headers: { ...headers, Authorization: `Bearer ${newToken}` },
        signal: AbortSignal.timeout(registryTimeoutMs)
      })
      return { response, token: newToken }
    }
  }

  return { response, token }
}

function extractDigestList(repoDigests = []) {
  return repoDigests
    .map((entry) => {
      const idx = String(entry).indexOf('@')
      return idx !== -1 ? String(entry).slice(idx + 1).toLowerCase() : null
    })
    .filter(Boolean)
}

function pickOciVersionLabel(labels = {}) {
  const candidates = [
    labels['org.opencontainers.image.version'],
    labels['org.label-schema.version'],
    labels.version
  ]
  for (const val of candidates) {
    const trimmed = String(val || '').trim()
    if (trimmed && !['unknown', 'null', 'undefined', 'latest', 'n/a'].includes(trimmed.toLowerCase())) {
      return trimmed
    }
  }
  return null
}

function isConcreteTag(tag) {
  const normalized = String(tag || '').trim().toLowerCase()
  if (!normalized || FLOATING_TAGS.has(normalized)) return false
  // Single major/minor number tags like "1" or "17" are usually rolling tags
  if (/^v?\d+$/.test(normalized)) return false
  return true
}

function shortDigest(digest) {
  if (!digest) return ''
  return String(digest).replace(/^sha256:/i, '').slice(0, 7)
}

function clipVersion(value) {
  const str = String(value || '').trim()
  if (!str) return null
  return str.length > 80 ? str.slice(0, 80) : str
}

function selectPlatformDigest(indexJson, osName = 'linux', archName = 'amd64', variant = '') {
  const manifests = Array.isArray(indexJson?.manifests) ? indexJson.manifests : []
  const exact = manifests.find((m) => {
    const p = m.platform || {}
    return String(p.os || '').toLowerCase() === osName
      && String(p.architecture || '').toLowerCase() === archName
      && (!variant || String(p.variant || '').toLowerCase() === variant)
  })
  if (exact?.digest) return String(exact.digest).toLowerCase()

  const fallback = manifests.find((m) => {
    const p = m.platform || {}
    return String(p.os || '').toLowerCase() === osName && String(p.architecture || '').toLowerCase() === archName
  })
  return fallback?.digest ? String(fallback.digest).toLowerCase() : null
}

async function fetchRemoteConfigVersion(baseUrl, encodedRepo, manifestJson, token) {
  const configDigest = manifestJson?.config?.digest
  if (!configDigest || !/^sha256:[a-f0-9]+$/i.test(configDigest)) return null
  const { response } = await registryRequest(baseUrl, `/v2/${encodedRepo}/blobs/${configDigest}`, {
    method: 'GET',
    token
  })
  if (!response.ok) return null
  const configData = await response.json().catch(() => null)
  return pickOciVersionLabel(configData?.config?.Labels || {})
}

export async function checkDockerImageVersion({ imageName, containerInfo = null }) {
  const targetImageRef = String(imageName || containerInfo?.imageName || '').trim()
  if (!targetImageRef) {
    throw createDockerError('IMAGE_NOT_FOUND', '请先填写 Docker 容器名称或镜像名称')
  }

  let localImage = null
  try {
    localImage = await inspectImage(containerInfo?.imageId || targetImageRef)
  } catch (error) {
    if (containerInfo?.imageId && targetImageRef !== containerInfo.imageId) {
      try {
        localImage = await inspectImage(targetImageRef)
      } catch {
        localImage = null
      }
    }
    if (!localImage && error.code !== 'IMAGE_NOT_FOUND') {
      throw error
    }
  }

  const refForParsing = (targetImageRef.startsWith('sha256:') && localImage?.repoTags?.[0] && !localImage.repoTags[0].includes('<none>'))
    ? localImage.repoTags[0]
    : targetImageRef

  const parsed = parseImageReference(refForParsing)
  if (!parsed) {
    throw createDockerError('INVALID_IMAGE_REF', `无法解析 Docker 镜像名称: ${refForParsing}`)
  }

  const localDigests = extractDigestList(localImage?.repoDigests || [])
  const localLabelVersion = pickOciVersionLabel({
    ...(localImage?.labels || {}),
    ...(containerInfo?.labels || {})
  })
  const primaryLocalDigest = localDigests[0] || localImage?.id || ''
  const localDisplay = localLabelVersion
    || (isConcreteTag(parsed.tag) ? parsed.tag : (primaryLocalDigest ? `${parsed.tag}@${shortDigest(primaryLocalDigest)}` : parsed.tag))

  if (!localDigests.length) {
    return {
      docker_image: refForParsing,
      local_version: clipVersion(localDisplay),
      remote_version: null,
      version_status: 0
    }
  }

  const baseUrl = resolveRegistryBaseUrl(parsed.registry)
  const encodedRepo = parsed.repository.split('/').map(encodeURIComponent).join('/')
  const manifestPath = `/v2/${encodedRepo}/manifests/${encodeURIComponent(parsed.tag)}`

  let headRes
  let token = null
  try {
    const result = await registryRequest(baseUrl, manifestPath, { method: 'HEAD' })
    headRes = result.response
    token = result.token
    if (headRes.status === 405) {
      const fallback = await registryRequest(baseUrl, manifestPath, { method: 'GET', token })
      headRes = fallback.response
      token = fallback.token
    }
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      throw createDockerError('REGISTRY_TIMEOUT', `连接镜像仓库 (${parsed.registry}) 超时，可配置 DOCKER_REGISTRY_MIRROR`)
    }
    throw createDockerError('REGISTRY_ERROR', `查询镜像仓库 (${parsed.registry}) 失败：${error.message}`)
  }

  if (headRes.status === 404) {
    throw createDockerError('REGISTRY_NOT_FOUND', `远程仓库未找到镜像 ${parsed.repository}:${parsed.tag}`)
  }
  if (headRes.status === 429) {
    throw createDockerError('REGISTRY_RATE_LIMITED', `镜像仓库 (${parsed.registry}) 请求次数受限，请稍后再试`)
  }
  if (!headRes.ok) {
    throw createDockerError('REGISTRY_ERROR', `镜像仓库返回 HTTP ${headRes.status}`)
  }

  const topDigest = (headRes.headers.get('docker-content-digest') || '').toLowerCase()
  const contentType = (headRes.headers.get('content-type') || '').toLowerCase()
  const isIndex = contentType.includes('manifest.list') || contentType.includes('image.index')

  // Fast path: top-level manifest/index digest already matches local RepoDigests
  if (topDigest && localDigests.includes(topDigest)) {
    return {
      docker_image: refForParsing,
      local_version: clipVersion(localDisplay),
      remote_version: clipVersion(localDisplay),
      version_status: 1
    }
  }

  // Slow path: resolve multi-arch manifest or fetch remote OCI version label
  let platformDigest = topDigest
  let remoteLabelVersion = null

  try {
    const { response: getRes, token: activeToken } = await registryRequest(baseUrl, manifestPath, {
      method: 'GET',
      token
    })
    if (getRes.ok) {
      const bodyText = await getRes.text()
      const computedDigest = `sha256:${crypto.createHash('sha256').update(bodyText).digest('hex')}`
      const effectiveTopDigest = topDigest || (getRes.headers.get('docker-content-digest') || computedDigest).toLowerCase()
      const manifestData = JSON.parse(bodyText)

      if (localDigests.includes(effectiveTopDigest)) {
        return {
          docker_image: refForParsing,
          local_version: clipVersion(localDisplay),
          remote_version: clipVersion(localDisplay),
          version_status: 1
        }
      }

      if (isIndex || Array.isArray(manifestData?.manifests)) {
        const selectedDigest = selectPlatformDigest(
          manifestData,
          localImage?.os || 'linux',
          localImage?.architecture || 'amd64',
          localImage?.variant || ''
        )
        if (selectedDigest) {
          platformDigest = selectedDigest
          if (localDigests.includes(selectedDigest)) {
            return {
              docker_image: refForParsing,
              local_version: clipVersion(localDisplay),
              remote_version: clipVersion(localDisplay),
              version_status: 1
            }
          }
          const { response: platRes } = await registryRequest(baseUrl, `/v2/${encodedRepo}/manifests/${selectedDigest}`, {
            method: 'GET',
            token: activeToken
          })
          if (platRes.ok) {
            const platJson = await platRes.json().catch(() => null)
            remoteLabelVersion = await fetchRemoteConfigVersion(baseUrl, encodedRepo, platJson, activeToken)
          }
        }
      } else {
        platformDigest = effectiveTopDigest
        remoteLabelVersion = await fetchRemoteConfigVersion(baseUrl, encodedRepo, manifestData, activeToken)
      }
    }
  } catch {
    // Keep digest-based comparison result even if reading remote config label fails
  }

  const effectiveDigest = platformDigest || topDigest
  if (!effectiveDigest) {
    return {
      docker_image: refForParsing,
      local_version: clipVersion(localDisplay),
      remote_version: null,
      version_status: 0
    }
  }

  const isUpToDate = localDigests.includes(effectiveDigest)
  let remoteDisplay
  if (remoteLabelVersion) {
    remoteDisplay = !isUpToDate && remoteLabelVersion === localLabelVersion
      ? `${remoteLabelVersion}@${shortDigest(effectiveDigest)}`
      : remoteLabelVersion
  } else {
    remoteDisplay = `${parsed.tag}@${shortDigest(effectiveDigest)}`
  }

  return {
    docker_image: refForParsing,
    local_version: clipVersion(localDisplay),
    remote_version: clipVersion(remoteDisplay),
    version_status: isUpToDate ? 1 : 2
  }
}
