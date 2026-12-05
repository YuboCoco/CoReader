import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { defaultModel } from './library.mjs';
import { apiModelEndpoints, complete, makeMessages, modelSelection, normalizeApiEndpoint } from './model.mjs';
import { availableEfforts, connectionNames, defaultLocalTranslationModel } from './model-capabilities.mjs';
import { fetchApiModelDirectory, normalizeModelDirectory } from './model-directory.mjs';
import { claudeRateLimits, readDeepSeekBalance, readKimiBalance } from './provider-usage.mjs';
import { createChatGPTAuth } from './chatgpt.mjs';
import { createKimiCode } from './kimi-code.mjs';
import { locateCodeBuddy, readCodeBuddyModels, runCodeBuddy } from './codebuddy.mjs';

const connectionProviders = Object.keys(connectionNames);
const apiProviders = [...Object.keys(apiModelEndpoints), 'compatible'];
const balanceReaders = { deepseek: readDeepSeekBalance, kimi: readKimiBalance };
const directoryLifetimeMs = 5 * 60 * 1000;

export function checkKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (key.length > 4096 || /[\r\n]/.test(key)) throw new Error('API Key 格式无效。');
  return key;
}

export function signalMessage(signal, failure) {
  if (!signal.aborted) return failure?.message || '模型请求失败。';
  return signal.reason?.name === 'TimeoutError' ? '模型请求超时，可稍后重试。' : '已取消生成。';
}

/**
 * Shared model-center, OAuth, CLI connection, usage, and credential service
 * used by both Electron main and the Tauri Node task service.
 */
export function createModelCenterService({
  library,
  dataDir,
  signal: lifetimeSignal,
  offlineTranslators,
  protect,
  unprotect,
  openBrowser,
  fetcher = fetch,
}) {
  const balances = new Map();
  let claudeLimits;
  const modelDirectories = new Map();

  const kimiCode = createKimiCode({
    home: join(dataDir, 'kimi-code'),
    signal: lifetimeSignal,
    openBrowser,
  });

  const chatgpt = createChatGPTAuth({
    fetcher,
    read() {
      const value = library.getSetting('chatgpt', '');
      return value ? JSON.parse(unprotect(value)) : null;
    },
    write(value) {
      library.setSetting('chatgpt', protect(JSON.stringify(value)));
    },
    openBrowser,
  });

  function currentConfig() {
    const config = library.getSetting('model', defaultModel);
    return connectionProviders.includes(config.provider) ? config : defaultModel;
  }

  function providerConfig(provider) {
    const current = currentConfig();
    if (!provider) return current;
    const saved = library.getSetting('model-' + provider, null);
    if (saved) return saved;
    if (provider === current.provider) return current;
    const endpoint = apiModelEndpoints[provider] || (provider === 'chatgpt' ? 'https://api.openai.com/v1' : '');
    return { provider, endpoint, model: '', effort: 'default', images: 'auto' };
  }

  function hasConnection(provider) {
    if (provider === 'chatgpt') {
      try { return chatgpt.status().connected; }
      catch { return false; }
    }
    const profile = providerConfig(provider);
    if (provider === 'workbuddy') return library.getSetting('workbuddy-connected', Boolean(profile.model));
    if (provider === 'kimi-code') return library.getSetting('kimi-code-connected', false);
    if (provider === 'compatible') return Boolean(profile.endpoint);
    return apiProviders.includes(provider) && Boolean(profile.secret);
  }

  function translationPreference() {
    const saved = library.getSetting('translation-routing', null)
      || { mode: library.getSetting('translation-mode', 'local') === 'configured' ? 'configured' : 'local' };
    if (saved.mode === 'separate' && connectionProviders.includes(saved.provider) && hasConnection(saved.provider)) return saved;
    if (saved.mode === 'configured' && currentConfig().model && hasConnection(currentConfig().provider)) return saved;
    const model = saved.mode === 'local' && offlineTranslators.has(saved.model) ? saved.model : defaultLocalTranslationModel;
    return { mode: 'local', model };
  }

  function parallelTranslationPreference() {
    const saved = library.getSetting('parallel-translation-routing', null);
    if (saved?.mode === 'local' && offlineTranslators.has(saved.model)) return saved;
    if (saved?.mode === 'separate' && connectionProviders.includes(saved.provider) && hasConnection(saved.provider)) return saved;
    return null;
  }

  function translateWithConfiguredProfile() {
    const preference = translationPreference();
    if (preference.mode !== 'separate') return currentConfig();
    return {
      ...providerConfig(preference.provider),
      model: preference.model,
      label: preference.label,
      contextWindow: preference.contextWindow,
      effort: preference.effort,
    };
  }

  function publicConfig() {
    const { secret, ...config } = currentConfig();
    return {
      ...config,
      translation: translationPreference(),
      parallelTranslation: parallelTranslationPreference(),
      hasOpenAlexKey: Boolean(library.getSetting('openalex', '')),
    };
  }

  function savedKey(previous = currentConfig()) {
    if (!previous.secret) return '';
    try {
      return unprotect(previous.secret);
    } catch {
      throw new Error('本机无法解密已保存的 API Key，请重新填写。');
    }
  }

  function requireKey(config, key) {
    if (config.provider !== 'compatible' && apiProviders.includes(config.provider) && !key) {
      throw new Error('请先在账号连接卡片中配置服务商 API Key。');
    }
  }

  function clearKimiCodeDirectory() {
    for (const key of modelDirectories.keys()) {
      if (key.startsWith('["kimi-code",')) modelDirectories.delete(key);
    }
  }

  async function discoverModels(input) {
    const { provider } = input;
    if (!connectionProviders.includes(provider)) throw new Error('请选择服务商。');
    const stored = providerConfig(provider);
    const endpoint = input.endpoint ?? stored.endpoint;
    let scope = '';
    let accountName = '';
    let list;
    if (provider === 'chatgpt') {
      const account = chatgpt.status();
      if (!account.connected) throw new Error('登录并授权后可检测账号模型。');
      scope = account.active;
      list = () => chatgpt.models();
    } else if (provider === 'kimi-code') {
      list = () => kimiCode.models({ refresh: input.refresh });
    } else if (provider === 'workbuddy') {
      const command = await locateCodeBuddy();
      if (!command) throw new Error('安装官方 CodeBuddy CLI 后可读取可用模型。');
      list = async () => {
        const result = await readCodeBuddyModels({
          command,
          workDir: join(dataDir, 'codebuddy-runner'),
          signal: lifetimeSignal,
        });
        accountName = result.accountName || '';
        return result.models;
      };
    } else {
      const key = input.key ?? savedKey(stored);
      requireKey(stored, key);
      const verified = !input.endpoint && input.key === undefined && ['glm', 'doubao', 'compatible'].includes(provider)
        ? normalizeModelDirectory([{ id: stored.verifiedModel }], provider) : [];
      if (verified.length && provider !== 'glm') return { models: verified };
      scope = createHash('sha256').update(key).digest('hex');
      list = async () => {
        try {
          const result = await fetchApiModelDirectory(provider, endpoint, key, {
            signal: lifetimeSignal,
            ...(provider === 'claude' ? { fetcher } : {}),
          });
          return [...result, ...verified.filter(({ id }) => !result.some((entry) => entry.id === id))];
        } catch (error) {
          if (verified.length && error.code === 'NO_MODEL_CATALOG') return verified;
          throw error;
        }
      };
    }
    const cacheKey = JSON.stringify([provider, endpoint, scope, stored.verifiedModel]);
    const cached = modelDirectories.get(cacheKey);
    if (!input.refresh && cached && Date.now() < cached.until) return cached.result;
    const entry = { until: Date.now() + directoryLifetimeMs, result: null };
    entry.result = Promise.resolve().then(list).then((models) => ({
      models,
      ...(accountName ? { accountName } : {}),
    })).catch((error) => {
      if (modelDirectories.get(cacheKey) === entry) modelDirectories.delete(cacheKey);
      throw error;
    });
    modelDirectories.set(cacheKey, entry);
    if (modelDirectories.size > 32) modelDirectories.delete(modelDirectories.keys().next().value);
    return entry.result;
  }

  async function modelConnection(provider, refresh = false) {
    if (!connectionProviders.includes(provider)) throw new Error('请选择服务商。');
    if (!hasConnection(provider)) return { provider, connected: false, models: [] };
    const profile = providerConfig(provider);
    const details = provider === 'compatible' ? { endpoint: profile.endpoint, verifiedModel: profile.verifiedModel } : {};
    try {
      const { models, accountName } = await discoverModels({ provider, refresh });
      return { provider, connected: true, models, accountName, ...details };
    } catch (error) {
      return { provider, connected: true, models: [], problem: error.message, ...details };
    }
  }

  async function allConnections() {
    return Promise.all(connectionProviders.map((provider) => modelConnection(provider)));
  }

  async function verifyApiModel(provider, credential, id, endpoint) {
    const models = normalizeModelDirectory([{ id }], provider);
    if (!models.length) {
      throw new Error(provider === 'doubao'
        ? '请输入火山方舟的 Model ID 或推理接入点 ID。' : '请输入有效的模型 ID。');
    }
    const effort = availableEfforts(provider, id, models[0]).ids.includes('low') ? 'low' : 'default';
    const config = modelSelection({ provider, model: id, effort, endpoint });
    const signal = AbortSignal.any([lifetimeSignal, AbortSignal.timeout(45000)]);
    await complete(config, credential, makeMessages('test'), { signal, maxTokens: 1024 });
    return { models, verifiedModel: id };
  }

  async function updateConnection(provider, { key, model, endpoint, disconnect } = {}) {
    if (provider !== 'workbuddy' && !apiProviders.includes(provider) && !(provider === 'kimi-code' && disconnect === true)) {
      throw new Error('请选择可配置的账号。');
    }
    if (disconnect) {
      if (provider === 'kimi-code') {
        await kimiCode.disconnect();
        clearKimiCodeDirectory();
      }
      const settings = ['workbuddy', 'kimi-code'].includes(provider) ? { [provider + '-connected']: false }
        : {
            ['model-' + provider]: {
              ...providerConfig(provider),
              secret: '',
              verifiedModel: '',
              ...(provider === 'compatible' ? { endpoint: '' } : {}),
            },
          };
      const current = currentConfig();
      if (current.provider === provider) settings.model = defaultModel;
      const translation = translationPreference();
      if (translation.provider === provider || (translation.mode === 'configured' && current.provider === provider)) {
        settings['translation-routing'] = { mode: 'local' };
      }
      library.setSettings(settings);
      return { provider, connected: false, models: [] };
    }
    const credential = provider === 'workbuddy' ? undefined : checkKey(key);
    requireKey({ provider }, credential);
    const customEndpoint = provider === 'compatible' ? normalizeApiEndpoint(endpoint) : undefined;
    const supportsModelId = provider === 'glm' || provider === 'doubao' || provider === 'compatible';
    const requestedModel = supportsModelId && typeof model === 'string' ? model.trim() : '';
    let result;
    if (requestedModel) result = await verifyApiModel(provider, credential, requestedModel, customEndpoint);
    else {
      try {
        result = await discoverModels({ provider, key: credential, endpoint: customEndpoint, refresh: true });
      } catch (error) {
        if (error.code !== 'NO_MODEL_CATALOG' || !supportsModelId) throw error;
        if (provider === 'doubao') throw new Error('方舟模型目录暂不可用，请填写 Model ID 或推理接入点 ID。');
        if (provider === 'compatible') throw new Error('该接口未提供模型目录，请填写模型 ID。');
      }
      if (provider === 'glm' && !result?.models.length) result = await verifyApiModel(provider, credential, 'glm-5.3-flash');
    }
    if (!result?.models.length && provider === 'compatible') throw new Error('该接口未返回可用模型，请填写模型 ID。');
    if (!result.models.length) {
      throw new Error(provider === 'doubao'
        ? '方舟未返回可用的豆包模型，请填写已开通的 Model ID 或推理接入点 ID。' : '该账号没有返回可用的文本模型。');
    }
    if (provider === 'workbuddy') {
      library.setSetting('workbuddy-connected', true);
    } else {
      const secret = credential ? protect(credential) : '';
      const credentials = {
        secret,
        ...(supportsModelId ? { verifiedModel: result.verifiedModel || '' } : {}),
        ...(customEndpoint ? { endpoint: customEndpoint } : {}),
      };
      const settings = { ['model-' + provider]: { ...providerConfig(provider), ...credentials } };
      const current = currentConfig();
      if (current.provider === provider) settings.model = { ...current, ...credentials };
      library.setSettings(settings);
    }
    return { provider, connected: true, ...result, ...(customEndpoint ? { endpoint: customEndpoint } : {}) };
  }

  async function connectionUsage(provider, refresh) {
    if (provider !== 'claude' && !Object.hasOwn(balanceReaders, provider)) return null;
    if (!hasConnection(provider)) return null;
    const secret = providerConfig(provider).secret;
    const key = savedKey(providerConfig(provider));
    const scope = createHash('sha256').update(key).digest('hex');
    if (provider === 'claude') return claudeLimits?.scope === scope ? claudeLimits.data : null;
    let entry = balances.get(provider);
    if (entry?.scope !== scope || (!refresh && entry.until < Date.now()) || refresh) {
      entry = { scope, until: Date.now() + 60000, pending: balanceReaders[provider](key, { signal: lifetimeSignal }) };
      balances.set(provider, entry);
    }
    try {
      const data = await entry.pending;
      return providerConfig(provider).secret === secret ? data : null;
    } catch (error) {
      if (balances.get(provider) === entry) balances.delete(provider);
      throw error;
    }
  }

  async function availableModel(provider, id) {
    if (!connectionProviders.includes(provider) || !id) throw new Error('请在模型设置中选择可用模型。');
    if (!hasConnection(provider)) throw new Error('请先在模型设置中连接 ' + connectionNames[provider] + '。');
    const account = provider === 'chatgpt' ? chatgpt.status().active : null;
    const { models } = await discoverModels({ provider });
    if (provider === 'chatgpt' && chatgpt.status().active !== account) throw new Error('ChatGPT 账号已切换，请重新选择模型。');
    if (!hasConnection(provider)) throw new Error('账号连接已更改，请重新选择模型。');
    const model = models.find((entry) => entry.id === id)
      || (provider === 'workbuddy' && id === 'default' ? models.find((entry) => entry.isDefault) : null);
    if (!model) throw new Error('当前连接未提供所选模型，请重新选择。');
    return model;
  }

  async function configuredSelection(input, advanced = false) {
    const entry = await availableModel(input?.provider, input?.model);
    const profile = providerConfig(input.provider);
    const sameModel = profile.model === entry.id;
    const contextWindow = advanced ? input.contextWindow || entry.contextWindow
      : input.contextWindow || (sameModel ? profile.contextWindow : null) || entry.contextWindow;
    const efforts = availableEfforts(input.provider, entry.id, entry);
    const preference = advanced ? input.images : sameModel ? profile.images : 'auto';
    const images = preference && preference !== 'auto' ? preference : entry.images || 'auto';
    return modelSelection({
      ...profile,
      model: entry.id,
      label: entry.label,
      contextWindow,
      images,
      effort: efforts.ids.includes(input.effort) ? input.effort : 'default',
    });
  }

  async function validateTranslation(input, question) {
    if (input?.mode === 'local') {
      const model = input.model ?? defaultLocalTranslationModel;
      if (!offlineTranslators.has(model)) throw new Error('请选择可用的离线翻译模型。');
      return { mode: 'local', model };
    }
    if (input?.mode === 'configured' && question) return { mode: 'configured' };
    if (input?.mode !== 'separate') throw new Error('请选择翻译模型。');
    const model = await configuredSelection(input);
    return {
      mode: 'separate',
      provider: model.provider,
      model: model.model,
      label: model.label,
      effort: model.effort,
      contextWindow: model.contextWindow,
    };
  }

  async function getCredential(config, key) {
    const active = config.provider === 'chatgpt' ? chatgpt.status().active : null;
    await availableModel(config.provider, config.model);
    if (config.provider === 'chatgpt') {
      const token = await chatgpt.token();
      if (chatgpt.status().active !== active) throw new Error('ChatGPT 账号已切换，请重试。');
      return token;
    }
    if (config.provider === 'compatible') {
      const profile = providerConfig('compatible');
      if (config.endpoint !== profile.endpoint) throw new Error('自定义 API 地址已更改，请重试。');
      return savedKey(profile);
    }
    requireKey(config, key);
    return key;
  }

  function completeModel(config, key, messages, options) {
    if (config.provider === 'kimi-code') return kimiCode.complete(config, messages, options);
    if (config.provider === 'workbuddy') {
      const signal = AbortSignal.any([lifetimeSignal, ...(options?.signal ? [options.signal] : [])]);
      return runCodeBuddy(config, messages, { ...options, signal, workDir: join(dataDir, 'codebuddy-runner') });
    }
    if (config.provider === 'claude') {
      const scope = createHash('sha256').update(key).digest('hex');
      return complete(config, key, messages, {
        ...options,
        fetcher,
        onHeaders(headers) {
          const data = claudeRateLimits(headers);
          if (data) claudeLimits = { scope, data };
        },
      });
    }
    return complete(config, key, messages, config.provider === 'chatgpt' ? { ...options, fetcher } : options);
  }

  async function kimiCodeLogin(action) {
    let result;
    if (action === 'begin') result = await kimiCode.beginLogin();
    else if (action === 'poll') result = await kimiCode.pollLogin();
    else if (action === 'cancel') return kimiCode.cancelLogin();
    else throw new Error('无效的 Kimi Code 授权操作。');
    if (result.status === 'authenticated') {
      clearKimiCodeDirectory();
      library.setSetting('kimi-code-connected', true);
    }
    return result;
  }

  async function saveModel(input) {
    const question = input.question ? await configuredSelection(input.question, true) : null;
    const translation = await validateTranslation(input.translation, question);
    const openAlexKey = checkKey(input.openAlexKey);
    const settings = { 'translation-routing': translation };
    if (Object.hasOwn(input, 'parallelTranslation')) {
      settings['parallel-translation-routing'] = input.parallelTranslation == null
        ? null : await validateTranslation(input.parallelTranslation);
    }
    if (question) {
      const saved = providerConfig(question.provider);
      const profile = {
        ...question,
        secret: saved.secret || '',
        ...(saved.verifiedModel ? { verifiedModel: saved.verifiedModel } : {}),
      };
      settings['model-' + question.provider] = profile;
      settings.model = profile;
    } else {
      settings.model = defaultModel;
    }
    if (openAlexKey || input.clearOpenAlex) settings.openalex = openAlexKey ? protect(openAlexKey) : '';
    library.setSettings(settings);
    return publicConfig();
  }

  async function saveParallelModel(input) {
    const selection = input == null ? null : await validateTranslation(input);
    library.setSettings({ 'parallel-translation-routing': selection });
    return publicConfig();
  }

  async function testModel(input) {
    const config = await configuredSelection(input, true);
    const key = await getCredential(config, savedKey(providerConfig(config.provider)));
    const signal = AbortSignal.timeout(30000);
    try {
      await completeModel(config, key, makeMessages('test'), { signal, maxTokens: config.effort === 'default' ? 1024 : 4096 });
    } catch (failure) {
      throw new Error(signalMessage(signal, failure));
    }
    return true;
  }

  function dispose() {
    chatgpt.cancel();
  }

  return {
    chatgpt,
    kimiCode,
    currentConfig,
    providerConfig,
    hasConnection,
    translationPreference,
    parallelTranslationPreference,
    translateWithConfiguredProfile,
    publicConfig,
    savedKey,
    discoverModels,
    modelConnection,
    allConnections,
    updateConnection,
    connectionUsage,
    availableModel,
    configuredSelection,
    validateTranslation,
    getCredential,
    completeModel,
    kimiCodeLogin,
    saveModel,
    saveParallelModel,
    testModel,
    dispose,
  };
}
