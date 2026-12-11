export const defaults = {
  baseUrl: 'https://www.kuaiaiapi.com',
  model: 'gpt-image-2.5',
  generationPath: '/v1/images/generations',
  editPath: '/v1/images/edits',
  taskPath: '/v1/images/tasks/{id}',
  requestMode: 'auto',
  asyncGenerationPath: '/v1/images/generations/async',
  asyncEditPath: '/v1/images/edits/async',
  imageField: 'image[]',
  timeout: 240,
  pollSeconds: 4,
  extra: {},
};

const KUAIAI_HOSTS = new Set(['www.kuaiaiapi.com', 'kuaiaiapi.com']);
const FAILED_TASK_STATES = ['FAILURE', 'FAILED', 'ERROR', 'CANCELED', 'CANCELLED'];
const DONE_TASK_STATES = ['SUCCESS', 'SUCCEEDED', 'COMPLETED', 'COMPLETE', 'DONE'];
const B64_KEYS = ['b64_json', 'image_base64', 'b64'];
const URL_KEYS = ['result_url', 'image_url', 'output_url', 'url'];
const SKIP_RECURSION_KEYS = new Set(['request', 'input', 'metadata', 'usage', 'error']);

/**
 * Normalize size text such as "2048 × 1152", "2048*1152", or "2048 X 1152" to "2048x1152".
 */
export function normalizeSize(raw) {
  const text = String(raw || '').trim();
  const match = text.match(/^(\d+)\s*[xX×*＊乘]\s*(\d+)$/);
  return match ? `${match[1]}x${match[2]}` : text;
}

/**
 * Parse a manual recovery input or pasted JSON/log snippet into `{ ref }` or `{ taskId }`.
 */
export function extractRecoveryFromText(raw) {
  const input = String(raw || '').trim();
  if (!input) throw new Error('请输入服务商提供的任务 ID 或完整 HTTPS 图片网址。');

  // Fast path: direct URL input
  if (/^https?:/i.test(input) && !/\s/.test(input)) {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('请使用不含账号密码的 HTTPS 原图网址。');
    }
    return { ref: url.href };
  }

  // Fast path: direct task ID input
  if (/^[A-Za-z0-9_-]{5,200}$/.test(input)) {
    return { taskId: input };
  }

  // Try parsing pasted JSON payload first
  try {
    const parsed = JSON.parse(input);
    const ref = imageRef(parsed);
    if (ref && /^https:\/\//i.test(ref)) {
      const url = new URL(ref);
      if (!url.username && !url.password) return { ref: url.href };
    }
    const taskId = extractTaskId(parsed);
    if (taskId && /^[A-Za-z0-9_-]{5,200}$/.test(taskId)) {
      return { taskId };
    }
  } catch {
    // Fall through to regex extraction for unstructured log text
  }

  const urlMatch = input.match(/https:\/\/[^\s"'`<>\]\)]+/i);
  if (urlMatch) {
    const cleaned = urlMatch[0].replace(/[.,;!?]+$/, '');
    const url = new URL(cleaned);
    if (url.protocol === 'https:' && !url.username && !url.password) {
      return { ref: url.href };
    }
  }

  const taskMatch =
    input.match(/(?:task_id|taskId)["'\s:=]+([A-Za-z0-9_-]{5,200})/i) ||
    input.match(/\b(task[_-][A-Za-z0-9_-]{4,195})\b/);
  if (taskMatch?.[1]) {
    return { taskId: taskMatch[1] };
  }

  throw new Error('请输入服务商提供的任务 ID 或完整 HTTPS 图片网址。');
}

export function submissionPath(config, hasImages) {
  const mode = config.requestMode || 'auto';
  const provider = KUAIAI_HOSTS.has(new URL(config.baseUrl).hostname);
  const directPath = hasImages ? config.editPath : config.generationPath;
  const defaultPath = hasImages ? defaults.editPath : defaults.generationPath;
  const asyncPath = hasImages
    ? config.asyncEditPath || defaults.asyncEditPath
    : config.asyncGenerationPath || defaults.asyncGenerationPath;
  return mode === 'async' || (mode === 'auto' && provider && directPath === defaultPath)
    ? asyncPath
    : directPath;
}

export function endpoint(config, path) {
  const base = new URL(config.baseUrl);
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(base.hostname)) {
    throw new Error('API 地址需要使用 HTTPS。');
  }
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('://')) {
    throw new Error('接口路径应为 /v1/... 形式的相对路径。');
  }
  // Accept both https://host and SDK-style https://host/v1 without repeating /v1.
  const basePath = base.pathname.replace(/\/+$/, '');
  const version = basePath.match(/\/(v\d+(?:beta\d*)?)$/)?.[1];
  const relative =
    version && (path === `/${version}` || path.startsWith(`/${version}/`))
      ? path.slice(version.length + 1)
      : path;
  const url = new URL(base.origin + basePath + relative);
  if (url.origin !== base.origin) throw new Error('接口路径不能指向其他站点。');
  return url.href;
}

const routeChecks = new Map();

export async function resolveSubmissionPath(config, hasImages, signal, onStatus = () => {}) {
  const candidate = submissionPath(config, hasImages);
  const direct = hasImages ? config.editPath : config.generationPath;
  if ((config.requestMode || 'auto') !== 'auto' || candidate === direct) return candidate;

  const url = endpoint(config, candidate);
  const cached = routeChecks.get(url);
  if (cached && cached.expires > Date.now()) return cached.promise;

  onStatus('正在检查服务商支持的连接方式');
  // Probe route availability BEFORE submitting any paid generation. Never use the user's key,
  // prompt or photos, and never repeat a real generation POST after a failure.
  const promise = (async () => {
    const response = await timedFetch(
      url,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer shiguang-route-check-invalid-key',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: '__shiguang_route_check__', prompt: '', n: 0 }),
      },
      Math.min(Number(config.timeout) || 15, 15),
      signal
    );
    if ([404, 405].includes(response.status)) return direct;
    // 415 (multipart-only edits route) and 422 (schema validation on dummy payload) both prove the route exists.
    if ([400, 401, 403, 415, 422].includes(response.status)) return candidate;
    throw new Error(`服务商接口检查返回 HTTP ${response.status}，请稍后重试或核对接口设置。`);
  })();

  routeChecks.set(url, { expires: Date.now() + 5 * 60 * 1000, promise });
  try {
    return await promise;
  } catch (error) {
    routeChecks.delete(url);
    throw error;
  }
}

export function findValue(obj, keys, validator = null) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    if (typeof obj[key] === 'string' && obj[key] && (!validator || validator(obj[key]))) {
      return obj[key];
    }
  }
  for (const [key, value] of Object.entries(obj)) {
    if (SKIP_RECURSION_KEYS.has(key)) continue;
    const result = findValue(value, keys, validator);
    if (result) return result;
  }
  return null;
}

function candidateContainers(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const data = payload.data;
  const images = payload.images;
  return [
    payload,
    Array.isArray(data) ? data[0] : data,
    Array.isArray(data?.data) ? data.data[0] : data?.data,
    payload.output,
    payload.result,
    Array.isArray(images) ? images[0] : images,
  ].filter((entry) => entry && typeof entry === 'object');
}

function isValidImageUrlValue(value) {
  return /^(https?:\/\/|\/|data:image\/)/i.test(value);
}

export function isInlineBase64(ref) {
  return (
    typeof ref === 'string' &&
    (ref.startsWith('data:') ||
      (!ref.startsWith('http') &&
        !ref.startsWith('/') &&
        /^[A-Za-z0-9+/=\r\n]+$/.test(ref) &&
        ref.length > 256))
  );
}

export function imageRef(payload) {
  const containers = candidateContainers(payload);
  for (const container of containers) {
    for (const key of B64_KEYS) {
      if (typeof container[key] === 'string' && container[key]) return container[key];
    }
  }
  for (const container of containers) {
    for (const key of URL_KEYS) {
      if (typeof container[key] === 'string' && isValidImageUrlValue(container[key])) {
        return container[key];
      }
    }
  }
  return (
    findValue(payload, B64_KEYS) ||
    findValue(payload, URL_KEYS, isValidImageUrlValue)
  );
}

export function extractTaskId(payload) {
  const containers = candidateContainers(payload);
  for (const container of containers) {
    if (typeof container.task_id === 'string' && container.task_id) return container.task_id;
  }
  const deepTaskId = findValue(payload, ['task_id']);
  if (deepTaskId) return deepTaskId;
  for (const container of [payload, payload?.data, payload?.output, payload?.result]) {
    if (container && typeof container === 'object' && typeof container.id === 'string' && container.id) {
      return container.id;
    }
  }
  return null;
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => {
      clearTimeout(timer);
      reject(new DOMException('已停止', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export async function timedFetch(url, options, seconds, signal) {
  const started = Date.now();
  let phase = 'connection';
  let httpStatus = null;
  let requestId = null;
  const ctrl = new AbortController();
  const stop = () => ctrl.abort(signal?.reason);
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(
    () => ctrl.abort(new DOMException('请求超时', 'TimeoutError')),
    seconds * 1000
  );
  try {
    const response = await fetch(url, {
      ...options,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: ctrl.signal,
    });
    phase = 'response-body';
    httpStatus = response.status;
    requestId = response.headers.get('x-request-id') || response.headers.get('request-id');
    // Read the body before clearing the timeout, including long streamed responses.
    const buffer = await response.arrayBuffer();
    return new Response(buffer, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch {
    if (signal?.aborted) throw new DOMException('已停止', 'AbortError');
    const error = new Error(
      ctrl.signal.aborted
        ? '等待接口响应超时。'
        : '浏览器未能收到完整接口响应，可能是连接中断或响应被浏览器拦截。'
    );
    error.outcome = 'unknown';
    error.diagnostic = {
      phase,
      httpStatus,
      requestId,
      elapsedMs: Date.now() - started,
      online: typeof navigator !== 'undefined' ? navigator.onLine : null,
      hidden: typeof document !== 'undefined' ? document.hidden : null,
    };
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

export function isRejectedRequest(status) {
  return status >= 400 && status < 500 && ![408, 409, 429].includes(status);
}

async function readPayload(response, queryingTask = false) {
  const raw = await response.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    const error = new Error(`HTTP ${response.status}：接口未返回完整 JSON。`);
    error.httpStatus = response.status;
    error.outcome = isRejectedRequest(response.status) ? 'failed' : 'unknown';
    throw error;
  }
  const terminalTask =
    queryingTask &&
    FAILED_TASK_STATES.includes((findValue(data, ['status', 'state']) || '').toUpperCase());
  if (!response.ok || (data?.error && !terminalTask)) {
    const msg =
      typeof data?.error === 'string'
        ? data.error
        : data?.error?.message || data?.message || response.statusText;
    const error = new Error(`HTTP ${response.status}：${String(msg).slice(0, 400)}`);
    error.httpStatus = response.status;
    error.outcome =
      [408, 409, 429].includes(response.status) || response.status >= 500 ? 'unknown' : 'failed';
    throw error;
  }
  return data;
}

export async function generateImage({
  config,
  key,
  prompt,
  refs,
  size,
  quality,
  signal,
  onStatus,
  resume = null,
  onCheckpoint = async () => {},
}) {
  let payload = {};
  let ref = resume?.ref || null;
  let taskId = resume?.taskId || null;
  const cleanSize = normalizeSize(size);

  if (!resume) {
    let path;
    try {
      path = await resolveSubmissionPath(config, refs.length > 0, signal, onStatus);
    } catch (error) {
      if (!signal.aborted) {
        error.message = `连接检查阶段：${error.message} 尚未提交生图，可以稍后重试。`;
      }
      error.stage = 'preflight';
      error.outcome = 'failed';
      throw error;
    }

    const headers = { Authorization: `Bearer ${key}` };
    const reserved = ['model', 'prompt', 'size', 'quality', 'n', 'image', 'images', 'image[]'];
    const extras = Object.fromEntries(
      Object.entries(config.extra || {}).filter(([k]) => !reserved.includes(k))
    );
    const values = { ...extras, model: config.model, prompt, size: cleanSize, quality, n: 1 };

    let body;
    if (refs.length) {
      body = new FormData();
      for (const [k, v] of Object.entries(values)) {
        body.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
      for (const item of refs) {
        body.append(config.imageField, item.blob, item.name);
      }
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(values);
    }

    onStatus('提交并等待生成结果');
    try {
      payload = await readPayload(
        await timedFetch(endpoint(config, path), { method: 'POST', headers, body }, config.timeout, signal)
      );
    } catch (error) {
      if ([404, 405].includes(error.httpStatus)) {
        error.message += ' 接口路径不可用，请在 API 设置中选择自动连接或核对服务商接口路径。';
      }
      error.message =
        `提交/接收生成结果阶段：${error.message}` +
        (error.outcome === 'failed' ? ' 服务商返回了错误。' : ' 网页尚未收到生成结果。');
      error.stage = 'submission';
      throw error;
    }
    ref = imageRef(payload);
  }

  if (!ref) {
    taskId = taskId || extractTaskId(payload);
    if (!taskId) {
      const error = new Error('接口未返回图片或任务 ID。请先查看服务商后台确认结果。');
      error.stage = 'submission';
      error.outcome = 'unknown';
      throw error;
    }
    await onCheckpoint({ taskId });

    const deadline = Date.now() + 15 * 60 * 1000;
    let connectionFailures = 0;
    while (Date.now() < deadline) {
      onStatus('服务端生成中');
      await wait(config.pollSeconds * 1000, signal);
      try {
        payload = await readPayload(
          await timedFetch(
            endpoint(config, config.taskPath.replace('{id}', encodeURIComponent(taskId))),
            { headers: { Authorization: `Bearer ${key}` } },
            config.timeout,
            signal
          ),
          true
        );
      } catch (error) {
        if (signal.aborted) throw error;
        // Only retry reads of an existing task. A failed POST is never resubmitted.
        if (
          (!error.httpStatus || [408, 429].includes(error.httpStatus) || error.httpStatus >= 500) &&
          ++connectionFailures <= 3
        ) {
          onStatus('查询连接中断，正在重新查询已有任务');
          continue;
        }
        error.message = `查询已有任务阶段：${error.message} 任务 ID 已保存，可继续获取，无需重新生成。`;
        error.stage = 'poll';
        throw error;
      }

      connectionFailures = 0;
      const status = (findValue(payload, ['status', 'state']) || '').toUpperCase();
      if (FAILED_TASK_STATES.includes(status)) {
        const error = new Error(
          findValue(payload, ['fail_reason', 'message', 'error']) || '服务端任务失败。'
        );
        error.outcome = 'failed';
        error.stage = 'task';
        throw error;
      }
      ref = imageRef(payload);
      if (ref) break;
      if (DONE_TASK_STATES.includes(status)) {
        throw new Error('任务已结束，但没有返回图片。');
      }
    }
    if (!ref) {
      throw new Error('等待任务超过 15 分钟。请在服务商后台确认结果，避免重复提交。');
    }
  }

  const resolvedTaskId = taskId || extractTaskId(payload) || null;
  // Inline base64 payloads are already in memory and will immediately be stored as a Blob;
  // skipping base64 checkpointing avoids writing multi-megabyte strings to IndexedDB twice.
  if (!isInlineBase64(ref)) {
    await onCheckpoint({ ref, taskId: resolvedTaskId });
  } else if (resolvedTaskId) {
    await onCheckpoint({ taskId: resolvedTaskId });
  }

  onStatus('已生成，正在获取原图');
  try {
    let blob;
    if (isInlineBase64(ref)) {
      const raw = ref.startsWith('data:') ? ref.slice(ref.indexOf(',') + 1) : ref;
      const binary = atob(raw.replace(/\s/g, ''));
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      const type = bytes[0] === 255 ? 'image/jpeg' : bytes[0] === 82 ? 'image/webp' : 'image/png';
      blob = new Blob([bytes], { type });
    } else {
      const url = new URL(ref, config.baseUrl);
      if (!['https:', 'http:'].includes(url.protocol)) {
        throw new Error('图片地址格式不支持。');
      }
      // Never forward a key to a third-party image host.
      // Signed image URLs usually work without Authorization; avoid an unnecessary CORS preflight.
      let response = await timedFetch(url.href, {}, 180, signal);
      if (key && [401, 403].includes(response.status) && url.origin === new URL(config.baseUrl).origin) {
        response = await timedFetch(
          url.href,
          { headers: { Authorization: `Bearer ${key}` } },
          180,
          signal
        );
      }
      if (!response.ok) {
        const error = new Error(`图片下载失败 HTTP ${response.status}`);
        error.httpStatus = response.status;
        throw error;
      }
      blob = await response.blob();
    }

    const signature = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const mime =
      signature[0] === 137 && signature[1] === 80
        ? 'image/png'
        : signature[0] === 255 && signature[1] === 216
          ? 'image/jpeg'
          : signature[0] === 82 && signature[8] === 87
            ? 'image/webp'
            : null;
    if (!mime) throw new Error('接口未返回支持的 PNG、JPG 或 WebP 图片。');
    if (blob.type !== mime) blob = new Blob([blob], { type: mime });
    const decoded = await createImageBitmap(blob).catch(() => {
      throw new Error('接口返回的内容不是有效图片。');
    });
    const dimensions = { width: decoded.width, height: decoded.height };
    decoded.close();
    return { blob, ...dimensions };
  } catch (error) {
    error.message = `已收到生成结果，但获取/读取原图失败：${error.message} 请用“重新获取图片”，不会再次提交生图。`;
    error.stage = 'download';
    throw error;
  }
}
