import { useEffect, useMemo, useRef, useState } from "react";
import Icon from "../components/Icon.jsx";
import { Field, Modal, Segmented, Spinner } from "../components/ui.jsx";
import {
  assignRoles,
  backupModule,
  ccSwitchPreview,
  listModels,
  oauthAccount,
  removeConnection,
  saveConnection,
  testProvider
} from "../lib/bridge.js";

const PROTOCOLS = [
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "responses", label: "Responses" }
];

// 预览环境（普通页面）没有 chrome API，读设置时直接跳过
const extStorage = () => (typeof chrome !== "undefined" ? chrome.storage?.local : null);

const EFFORTS = [
  { value: "", label: "默认" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "max", label: "极高" }
];

function modelIdsOf(list) {
  return [...new Set((Array.isArray(list) ? list : []).map((item) => {
    if (typeof item === "string") return item.trim();
    return String(item?.id || item?.model || item?.slug || "").trim();
  }).filter(Boolean))];
}

const PRESETS = [
  { id: "openai", name: "OpenAI", protocol: "openai", endpoint: "https://api.openai.com/v1", model: "gpt-4.1-mini" },
  { id: "anthropic", name: "Anthropic", protocol: "anthropic", endpoint: "https://api.anthropic.com/v1", model: "claude-sonnet-5-5" },
  { id: "responses", name: "OpenAI Responses", protocol: "responses", endpoint: "https://api.openai.com/v1", model: "gpt-5" },
  { id: "deepseek", name: "DeepSeek", protocol: "openai", endpoint: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { id: "anthropic-compat", name: "Anthropic 兼容服务（示例）", protocol: "anthropic", endpoint: "https://api.example.com/v1", model: "claude-sonnet-5-5" },
  { id: "chatgpt", name: "ChatGPT 订阅", kind: "subscription", auth: "chatgpt", protocol: "responses", endpoint: "https://chatgpt.com/backend-api/codex", model: "" },
  { id: "grok", name: "Grok 订阅", kind: "subscription", auth: "grok", protocol: "responses", endpoint: "https://api.x.ai/v1", model: "grok-4.7" },
  { id: "blank", name: "自定义连接", protocol: "openai", endpoint: "", model: "" }
];

const LANGUAGES = [
  { value: "auto", label: "自动（英 ⇄ 中）" },
  { value: "zh-CN", label: "简体中文" },
  { value: "zh-TW", label: "繁體中文" },
  { value: "en", label: "英语" },
  { value: "ja", label: "日语" },
  { value: "ko", label: "韩语" },
  { value: "fr", label: "法语" },
  { value: "de", label: "德语" },
  { value: "es", label: "西班牙语" },
  { value: "ru", label: "俄语" },
  { value: "pt", label: "葡萄牙语" },
  { value: "it", label: "意大利语" },
  { value: "ar", label: "阿拉伯语" }
];

function newConnectionId() {
  return `c_${Math.random().toString(36).slice(2, 10)}`;
}

function connectionModelSummary(item, config = {}, roles) {
  const ai = item.kind === "subscription"
    ? config.pdfAiOAuthModel || config.pdfAiModel
    : config.pdfAiModel || config.openaiModel;
  const translation = item.kind === "subscription"
    ? config.translationOAuthModel || ai
    : config.openaiModel;
  if (roles.translation === item.id && roles.ai === item.id && translation !== ai) {
    return `翻译 ${translation || "未设置"} · AI ${ai || "未设置"}`;
  }
  const model = roles.translation === item.id ? translation : ai || translation;
  return model || "未设置模型";
}

// 预设和 CC Switch 导入共用同一份配置结构，避免两条路径写出的字段不一致
function connectionConfig(chosen, id) {
  const subscription = chosen.kind === "subscription";
  return {
    version: 3,
    providerProfile: id,
    textProvider: subscription ? "automatic" : "openai-compatible",
    fallbackEnabled: !subscription && chosen.protocol === "openai",
    requestTimeoutMs: 8000,
    pdfAiTimeoutMs: 60000,
    pdfAiStreaming: true,
    apiProtocol: chosen.protocol,
    anthropicMaxTokens: 64000,
    openaiEndpoint: chosen.endpoint,
    openaiModel: chosen.model,
    pdfAiModel: subscription ? chosen.model : "",
    pdfAiAuth: chosen.auth || "api-key",
    pdfAiOAuthModel: subscription ? chosen.model : "",
    translationOAuthModel: subscription ? chosen.model : "",
    openaiResponsePath: chosen.protocol === "anthropic" ? "content.0.text"
      : chosen.protocol === "responses" ? "output_text" : "choices.0.message.content",
    reasoningEffort: "",
    translationReasoningEffort: ""
  };
}

export default function SettingsPage({
  translation,
  uiSettings,
  words,
  papers,
  onClose,
  onRefreshTranslation,
  onUiSettings,
  showToast
}) {
  const [section, setSection] = useState("model");
  const [view, setSectionView] = useState("list");
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [models, setModels] = useState([]);
  const [oauthStatus, setOauthStatus] = useState(null);
  const [revealKey, setRevealKey] = useState(false);
  const [stats, setStats] = useState(null);
  const [ccSwitch, setCcSwitch] = useState({ open: false, loading: false, items: [], missing: false, error: "", selected: [], busy: false });
  const restoreRef = useRef(null);
  const folderRestoreRef = useRef(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupProgress, setBackupProgress] = useState("");
  const [pendingRestore, setPendingRestore] = useState(null);

  const connections = translation?.connections || [];
  const roles = translation?.roles || { translation: "", ai: "" };
  const profiles = translation?.profiles || {};

  useEffect(() => {
    if (section !== "data" || stats) return;
    (async () => {
      try {
        const area = extStorage();
        const stored = (area ? await area.get(['lexiloopPdfAnnotations', 'lexiloopPdfAiHistory']) : {}) || {};
        setStats({
          words: words.length,
          papers: papers.length,
          annotations: Object.keys(stored.lexiloopPdfAnnotations || {}).length,
          conversations: Object.keys(stored.lexiloopPdfAiHistory || {}).length
        });
      } catch {
        setStats({ words: words.length, papers: papers.length, annotations: 0, conversations: 0 });
      }
    })();
  }, [section, stats, words.length, papers.length]);

  const startAdd = (preset) => {
    const chosen = preset || PRESETS[PRESETS.length - 1];
    const id = newConnectionId();
    setDraft({
      mode: "new",
      id,
      kind: chosen.kind || "api",
      name: chosen.name,
      apiKey: "",
      config: connectionConfig(chosen, id)
    });
    setModels([]);
    setRevealKey(false);
    setSectionView("detail");
  };

  const startEdit = (id) => {
    const record = profiles[id];
    if (!record) return;
    setDraft({
      mode: "edit",
      id,
      kind: record.kind === "subscription" ? "subscription" : "api",
      source: record.source || "",
      name: record.name,
      apiKey: "",
      hasApiKey: record.hasApiKey,
      config: { ...record.config }
    });
    setModels([]);
    setOauthStatus(null);
    setRevealKey(false);
    setSectionView("detail");
  };

  const ccSwitchKey = (item) => item.source || item.name;

  const openCcSwitch = async () => {
    setCcSwitch({ open: true, loading: true, items: [], missing: false, error: "", selected: [], busy: false });
    try {
      const result = await ccSwitchPreview();
      const rows = Array.isArray(result?.providers) ? result.providers : [];
      const convert = globalThis.LexiLoopCcSwitch?.fromRows;
      const items = typeof convert === "function" ? convert(rows) : [];
      setCcSwitch(current => ({
        ...current,
        loading: false,
        items,
        missing: Boolean(result?.missing) && !items.length,
        error: typeof convert === "function" ? "" : "导入模块未加载，请重新加载扩展",
        selected: items.filter(item => !item.skip).map(ccSwitchKey)
      }));
    } catch (error) {
      setCcSwitch(current => ({ ...current, loading: false, error: error.message || "无法读取 CC Switch" }));
    }
  };

  const toggleCcSwitch = (key) => setCcSwitch(current => ({
    ...current,
    selected: current.selected.includes(key)
      ? current.selected.filter(item => item !== key)
      : [...current.selected, key]
  }));

  const importFromCcSwitch = async () => {
    const picked = ccSwitch.items.filter(item => !item.skip && ccSwitch.selected.includes(ccSwitchKey(item)));
    if (!picked.length) { showToast("先勾选要导入的连接", { tone: "error" }); return; }
    setCcSwitch(current => ({ ...current, busy: true }));
    let done = 0;
    for (const [index, item] of picked.entries()) {
      try {
        const id = newConnectionId();
        await saveConnection(
          connectionConfig({ protocol: item.protocol, endpoint: item.endpoint, model: item.model, name: item.name }, id),
          {
            apiKey: item.apiKey,
            activate: !connections.length && index === 0,
            connection: { name: item.name, kind: "api", source: item.source }
          }
        );
        done += 1;
      } catch { /* 单条失败不应该中断其余导入 */ }
    }
    await onRefreshTranslation();
    setCcSwitch({ open: false, loading: false, items: [], missing: false, error: "", selected: [], busy: false });
    showToast(done === picked.length ? `已导入 ${done} 条连接` : `已导入 ${done} / ${picked.length} 条连接`);
  };

  const patchDraft = (patch) => setDraft((current) => current ? { ...current, ...patch } : current);
  const patchConfig = (patch) => setDraft((current) => current
    ? { ...current, config: { ...current.config, ...patch } }
    : current);

  const save = async () => {
    if (!draft || busy) return;
    setBusy(true);
    try {
      await saveConnection(draft.config, {
        apiKey: draft.apiKey || undefined,
        activate: draft.mode === "new",
        connection: { name: draft.name, kind: draft.kind || "api", source: draft.source || "" }
      });
      await onRefreshTranslation();
      setSectionView("list");
      showToast(draft.mode === "new" ? "已添加连接" : "已保存");
    } catch (error) {
      showToast(error.message, { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const test = async (role) => {
    if (!draft || busy) return;
    const label = role === "ai" ? "PDF AI" : "翻译";
    setBusy(true);
    try {
      const result = await testProvider(draft.config, draft.apiKey || undefined, role);
      showToast(`${label}测试通过${result.model ? ` · ${result.model}` : ""}`);
    } catch (error) {
      showToast(`${label}测试失败：${error.message}`, { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const loadModels = async () => {
    if (!draft || busy) return;
    setBusy(true);
    try {
      const result = isSubscriptionDraft
        ? await oauthAccount(subscriptionProvider(draft), "models")
        : await listModels(draft.config, draft.apiKey || undefined);
      const ids = modelIdsOf(result.models);
      setModels(ids);
      if (!ids.length) {
        showToast(result.warning || "没有取到模型列表，可直接手填模型名");
        return;
      }
      if (!isSubscriptionDraft) return;
      const translation = draft.config.translationOAuthModel || draft.config.pdfAiOAuthModel || draft.config.pdfAiModel || "";
      const ai = draft.config.pdfAiOAuthModel || draft.config.pdfAiModel || draft.config.openaiModel || "";
      const patch = {};
      if (!ids.includes(translation)) patch.translationOAuthModel = ids[0];
      if (!ids.includes(ai)) {
        patch.pdfAiOAuthModel = ids[0];
        patch.pdfAiModel = ids[0];
      }
      if (Object.keys(patch).length) {
        patchConfig(patch);
        const rejected = [translation, ai].find((item) => item && !ids.includes(item));
        showToast(`${rejected || "当前模型"} 不在订阅可用列表里，已填入 ${ids[0]}。点保存后再生效。`);
      }
    } catch (error) {
      showToast(error.message, { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const checkOauth = async () => {
    if (!isSubscriptionDraft || busy) return;
    setBusy(true);
    try {
      const provider = subscriptionProvider(draft);
      const result = await oauthAccount(provider, "status");
      setOauthStatus(result);
      if (result.pending && result.userCode) showToast(`请在授权页面输入代码：${result.userCode}`);
      else showToast(result.account ? "订阅已登录" : "尚未登录，请点击登录");
    } catch (error) {
      showToast(error.message, { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const loginOauth = async () => {
    if (!isSubscriptionDraft || busy) return;
    setBusy(true);
    try {
      const provider = subscriptionProvider(draft);
      const result = await oauthAccount(provider, "login");
      setOauthStatus(result);
      showToast(result.userCode ? `授权代码：${result.userCode}` : "已打开登录页面");
    } catch (error) {
      showToast(error.message, { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id) => {
    try {
      await removeConnection(id);
      await onRefreshTranslation();
      setSectionView("list");
      showToast("已删除连接，密钥保留在本机");
    } catch (error) {
      showToast(error.message, { tone: "error" });
    }
  };

  const updateRole = async (role, id) => {
    try {
      await assignRoles({ [role]: id });
      await onRefreshTranslation();
    } catch (error) {
      showToast(error.message, { tone: "error" });
    }
  };

  const startBackup = async (light) => {
    const backup = backupModule();
    if (!backup?.exportData) { showToast("备份模块未加载，请重新加载扩展"); return; }
    setBackupBusy(true);
    try {
      if (!light && typeof window.showDirectoryPicker === "function") {
        const folder = await window.showDirectoryPicker({ mode: "readwrite" });
        await backup.exportFolder(folder, (count) => setBackupProgress(`已写入 ${count} 个文件`));
        showToast("完整备份文件夹已保存");
        return;
      }
      const blob = await backup.exportData({ light });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `lexiloop-${light ? "light" : "backup"}-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      showToast(light ? "已生成轻量备份" : "已生成完整 JSON 备份");
    } catch (error) {
      if (error.name !== "AbortError") showToast(error.message, { tone: "error" });
    } finally {
      setBackupBusy(false);
      setBackupProgress("");
    }
  };

  const handleRestore = (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) setPendingRestore({ kind: "json", file });
  };

  const handleFolderRestore = (event) => {
    const files = [...(event.target.files || [])];
    event.target.value = "";
    if (!files.length) return;
    const parts = new Map(files.filter(file => file.webkitRelativePath.split("/").length === 2).map(file => [file.name, file]));
    if (!parts.has("lexiloop-backup.json")) {
      showToast("请选择包含 lexiloop-backup.json 的备份子文件夹", { tone: "error" });
      return;
    }
    setPendingRestore({ kind: "folder", parts });
  };

  const confirmRestore = async () => {
    const backup = backupModule();
    if (!pendingRestore || backupBusy) return;
    if (!backup?.recover) { showToast("备份模块未加载，请重新加载扩展", { tone: "error" }); return; }
    setBackupBusy(true);
    try {
      if (pendingRestore.kind === "folder") await backup.importFolder(pendingRestore.parts);
      else if (pendingRestore.kind === "json") await backup.importData(pendingRestore.file);
      else await backup.recover();
      showToast("已恢复备份，正在刷新");
      window.setTimeout(() => window.location.reload(), 800);
    } catch (error) {
      showToast(error.message, { tone: "error" });
    } finally {
      setBackupBusy(false);
      setPendingRestore(null);
    }
  };

  const roleOptions = useMemo(() => {
    return connections.map(item => ({ value: item.id, label: item.name }));
  }, [connections]);
  function subscriptionProvider(draft) {
  const auth = draft?.config?.pdfAiAuth;
  if (auth === "grok" || auth === "chatgpt") return auth;
  const hint = `${draft?.name || ""} ${draft?.config?.openaiModel || ""} ${draft?.config?.pdfAiModel || ""} ${draft?.config?.pdfAiOAuthModel || ""}`.toLowerCase();
  return hint.includes("grok") ? "grok" : "chatgpt";
}

  const isSubscriptionDraft = Boolean(draft && (draft.kind === "subscription"
    || draft.config.pdfAiAuth === "chatgpt" || draft.config.pdfAiAuth === "grok"));

  return (
    <div className="settings-page">
      <div className="settings-bar">
        <button type="button" className="btn btn-ghost btn-icon" onClick={onClose} aria-label="返回">
          <Icon name="chevron" size={15} className="rotate-180" />
        </button>
        <h1>设置</h1>
        <Segmented
          value={section}
          onChange={setSection}
          options={[
            { value: "model", label: "模型" },
            { value: "prefs", label: "偏好" },
            { value: "data", label: "数据" }
          ]}
        />
      </div>

      <div className="settings-scroll">
        {section === "model" && view === "list" ? (
          <div className="animate-fade">
            <div className="sheet sheet-pad">
              <p className="section-title">连接用途</p>
              <div className="mt-2 grid gap-2">
                <Field label="翻译使用">
                  <select className="field" value={roles.translation || ""} onChange={(event) => updateRole("translation", event.target.value)}>
                    <option value="">内置翻译</option>
                    {roleOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                </Field>
                <Field label="AI 使用">
                  <select className="field" value={roles.ai || ""} onChange={(event) => updateRole("ai", event.target.value)}>
                    <option value="">关闭 PDF AI</option>
                    {roleOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                </Field>
              </div>
              {!connections.length ? (
                <p className="mt-2 text-[11px] text-muted-foreground">没有连接时，划词与句子翻译仍走内置免费翻译；PDF AI 需要先添加一条连接。</p>
              ) : null}
            </div>

            <div className="sheet stack-gap">
              <div className="flex items-center justify-between border-b border-border px-3 py-2">
                <p className="section-title">已添加的连接</p>
                <span className="meta-count">{connections.length}</span>
              </div>
              {connections.length ? connections.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="settings-row"
                  onClick={() => startEdit(item.id)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-foreground">{item.name}</span>
                      {item.kind === "subscription" ? <span className="chip">订阅</span> : null}
                      {roles.translation === item.id || roles.ai === item.id ? (
                        <span className="chip">
                          {roles.translation === item.id && roles.ai === item.id ? "翻译 · AI" : roles.translation === item.id ? "翻译" : "AI"}
                        </span>
                      ) : null}
                    </span>
                    <span className="mono mt-0.5 block truncate text-[11px] text-muted-foreground">
                      {connectionModelSummary(item, profiles[item.id]?.config, roles)}
                      {" · "}
                      {profiles[item.id]?.config?.apiProtocol === "anthropic" ? "Anthropic" : profiles[item.id]?.config?.apiProtocol === "responses" ? "Responses" : "OpenAI"}
                    </span>
                  </span>
                  <Icon name="chevron" size={14} className="shrink-0 text-muted-foreground" />
                </button>
              )) : (
                <div className="px-3 py-6 text-center">
                  <p className="text-ui-sm text-muted-foreground">还没有连接</p>
                </div>
              )}
            </div>

            <div className="stack-gap">
              <p className="section-title mb-2 px-1">添加连接</p>
              <div className="sheet">
                {PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="preset-row"
                    onClick={() => startAdd(preset)}
                  >
                    <span>{preset.name}</span>
                    <small>{preset.kind === "subscription" ? "订阅" : preset.protocol}</small>
                  </button>
                ))}
                <button type="button" className="preset-row" aria-label="从 CC Switch 导入" onClick={openCcSwitch}>
                  <span>从 CC Switch 导入</span>
                  <small aria-hidden="true">本机</small>
                </button>
              </div>
              <p className="mt-2 px-1 text-[11px] leading-relaxed text-muted-foreground">
                订阅登录沿用 ChatGPT / Grok 账号。自定义 API 的密钥只留在本机。
              </p>
            </div>
          </div>
        ) : null}

        {section === "model" && view === "detail" && draft ? (
          <div className="animate-fade">
            <button type="button" className="back-link" onClick={() => setSectionView("list")}>
              <Icon name="chevron" size={12} className="rotate-180" />
              连接列表
            </button>

            <div className="sheet sheet-pad form-stack">
              <Field label="名称">
                <input className="field" value={draft.name} onChange={(event) => patchDraft({ name: event.target.value })} placeholder="例如：DeepSeek 翻译" />
              </Field>
              {!isSubscriptionDraft ? (
                <>
                  <div>
                    <Field label="API 地址" hint="填到 /v1 即可，接口路径会按协议自动补全">
                      <input className="field" value={draft.config.openaiEndpoint} onChange={(event) => patchConfig({ openaiEndpoint: event.target.value })} placeholder="https://api.example.com/v1" />
                    </Field>
                  </div>
                  <div>
                    <Field label="接口协议">
                      <select
                        className="field"
                        value={draft.config.apiProtocol}
                        onChange={(event) => {
                          const protocol = event.target.value;
                          patchConfig({
                            apiProtocol: protocol,
                            openaiResponsePath: protocol === "anthropic" ? "content.0.text" : protocol === "responses" ? "output_text" : "choices.0.message.content"
                          });
                        }}
                      >
                        {PROTOCOLS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                      </select>
                    </Field>
                  </div>
                  <div>
                    <Field label="API Key" hint={draft.mode === "edit" && draft.hasApiKey ? "已保存在本机，留空则不变" : "只保存在本机，不会同步到云端"}>
                      <div className="flex gap-1.5">
                        <input
                          className="field"
                          type={revealKey ? "text" : "password"}
                          value={draft.apiKey}
                          onChange={(event) => patchDraft({ apiKey: event.target.value })}
                          placeholder={draft.mode === "edit" && draft.hasApiKey ? "••••••••" : "粘贴密钥"}
                          autoComplete="off"
                        />
                        <button type="button" className="btn btn-icon shrink-0" onClick={() => setRevealKey((value) => !value)} title="显示或隐藏" aria-label="显示或隐藏密钥">
                          <Icon name="key" size={14} />
                        </button>
                      </div>
                    </Field>
                  </div>
                  <div>
                    <Field label="翻译模型" hint="可手动输入模型 ID，或从接口读取">
                      <div className="flex gap-1.5">
                        <input className="field font-mono" aria-label="模型" value={draft.config.openaiModel} onChange={(event) => patchConfig({ openaiModel: event.target.value })} placeholder="模型名称 / ID" />
                        <button type="button" className="btn shrink-0" onClick={loadModels} disabled={busy}>取列表</button>
                      </div>
                    </Field>
                    {models.length ? (
                      <select
                        className="field mt-1.5"
                        aria-label="从模型列表选择"
                        value=""
                        onChange={(event) => { if (event.target.value) patchConfig({ openaiModel: event.target.value }); }}
                      >
                        <option value="">从列表选择（{models.length}）</option>
                        {models.map((model) => <option key={model} value={model}>{model}</option>)}
                      </select>
                    ) : null}
                  </div>
                  <Field label="PDF AI 模型" hint="留空时使用翻译模型">
                    <input className="field font-mono" aria-label="PDF AI 模型" value={draft.config.pdfAiModel || ""} onChange={(event) => patchConfig({ pdfAiModel: event.target.value })} placeholder={draft.config.openaiModel || "模型名称 / ID"} />
                  </Field>
                </>
              ) : (
                <div className="form-stack border-t border-border pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="section-title">订阅模型</p>
                    <div className="flex items-center gap-1.5">
                      <button type="button" className="btn shrink-0" onClick={loadModels} disabled={busy}>取列表</button>
                      <span className="chip">{oauthStatus?.account ? "已登录" : "登录状态未知"}</span>
                    </div>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">翻译和 PDF AI 可以分别选模型。ChatGPT 订阅不能用 gpt-5 这类旧模型名，先点「取列表」，再保存。</p>
                  <div className="mt-2 flex gap-1.5">
                    <button type="button" className="btn btn-primary flex-1" onClick={loginOauth} disabled={busy}>登录 {subscriptionProvider(draft) === "grok" ? "Grok" : "ChatGPT"}</button>
                    <button type="button" className="btn" onClick={checkOauth} disabled={busy}>刷新状态</button>
                  </div>
                  {oauthStatus?.userCode ? <p className="auth-code">授权代码 {oauthStatus.userCode}</p> : null}
                  <Field label="翻译模型" hint="留空时使用 AI 模型">
                    <input className="field font-mono" aria-label="翻译模型" value={draft.config.translationOAuthModel || ""} onChange={(event) => patchConfig({ translationOAuthModel: event.target.value })} placeholder={draft.config.pdfAiOAuthModel || draft.config.pdfAiModel || "选择或输入模型"} />
                  </Field>
                  {models.length ? (
                    <select className="field" aria-label="从列表选择翻译模型" value="" onChange={(event) => { if (event.target.value) patchConfig({ translationOAuthModel: event.target.value }); }}>
                      <option value="">翻译模型：从列表选择（{models.length}）</option>
                      {models.map((model) => <option key={model} value={model}>{model}</option>)}
                    </select>
                  ) : null}
                  <Field label="AI 模型">
                    <input className="field font-mono" aria-label="AI 模型" value={draft.config.pdfAiOAuthModel || draft.config.pdfAiModel || ""} onChange={(event) => patchConfig({ pdfAiOAuthModel: event.target.value, pdfAiModel: event.target.value })} placeholder={draft.config.pdfAiAuth === "grok" ? "grok-4.7" : "先取列表，例如 gpt-6.1-sol"} />
                  </Field>
                  {models.length ? (
                    <select className="field" aria-label="从列表选择 AI 模型" value="" onChange={(event) => { if (event.target.value) patchConfig({ pdfAiOAuthModel: event.target.value, pdfAiModel: event.target.value }); }}>
                      <option value="">AI 模型：从列表选择（{models.length}）</option>
                      {models.map((model) => <option key={`ai-${model}`} value={model}>{model}</option>)}
                    </select>
                  ) : null}
                </div>
              )}
              <div>
                <Field label="推理强度" hint="订阅模型和推理模型才需要；普通翻译模型保持默认">
                  <select className="field" value={draft.config.reasoningEffort || ""} onChange={(event) => patchConfig({ reasoningEffort: event.target.value })}>
                    {EFFORTS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                  </select>
                </Field>
              </div>

              <div className="mt-4 flex items-center gap-2 border-t border-border pt-3">
                <button type="button" className="btn" onClick={() => test("translation")} disabled={busy}>测试翻译</button>
                <button type="button" className="btn" onClick={() => test("ai")} disabled={busy}>测试 PDF AI</button>
                <button type="button" className="btn btn-primary ml-auto" onClick={save} disabled={busy}>
                  {busy ? "处理中" : draft.mode === "new" ? "添加并启用" : "保存"}
                </button>
              </div>
              {draft.mode === "edit" ? (
                <button type="button" className="link-danger" onClick={() => remove(draft.id)}>
                  删除这条连接（密钥保留在本机）
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {section === "prefs" ? (
          <div className="form-stack animate-fade">
            <div className="sheet sheet-pad">
              <Field label="翻译成" hint="划词、快捷键和 PDF 对照翻译都按这个设置">
                <select
                  className="field"
                  value={uiSettings.targetLanguage || "auto"}
                  onChange={async (event) => {
                    const value = event.target.value;
                    const next = { ...uiSettings, targetLanguage: value };
                    onUiSettings(next);
                    const area = extStorage();
                    if (!area) return;
                    try {
                      const stored = await area.get('lexiloopSettings') || {};
                      await area.set({ lexiloopSettings: { ...(stored.lexiloopSettings || {}), targetLanguage: value } });
                    } catch (error) {
                      showToast(error.message, { tone: "error" });
                    }
                  }}
                >
                  {LANGUAGES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                </select>
              </Field>
            </div>

            <div className="sheet">
              {[
                { key: "selectionBubbleEnabled", title: "划词气泡", hint: "选中文字后显示翻译气泡" },
                { key: "enhancedPdfEnabled", title: "增强 PDF", hint: "在 PDF 页面上启用划词与批注" }
              ].map((item) => (
                <label key={item.key} className="pref-row">
                  <span className="min-w-0 flex-1">
                    <span className="block text-ui text-foreground">{item.title}</span>
                    <span className="block text-[11px] text-muted-foreground">{item.hint}</span>
                  </span>
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-[var(--primary)]"
                    checked={uiSettings[item.key] !== false}
                    onChange={async (event) => {
                      const value = event.target.checked;
                      const next = { ...uiSettings, [item.key]: value };
                      onUiSettings(next);
                      const area = extStorage();
                      if (!area) return;
                      try {
                        const stored = await area.get('lexiloopSettings') || {};
                        await area.set({ lexiloopSettings: { ...(stored.lexiloopSettings || {}), [item.key]: value } });
                      } catch (error) {
                        showToast(error.message, { tone: "error" });
                      }
                    }}
                  />
                </label>
              ))}
            </div>

            <button
              type="button"
              className="btn w-full justify-between"
              onClick={async () => {
                try {
                  await chrome.runtime?.sendMessage?.({ type: "OPEN_SHORTCUT_SETTINGS" });
                } catch (error) {
                  showToast(error.message, { tone: "error" });
                }
              }}
            >
              <span>快捷键设置</span>
              <Icon name="external" size={13} className="text-muted-foreground" />
            </button>
          </div>
        ) : null}

        {section === "data" ? (
          <div className="form-stack animate-fade">
            <div className="sheet sheet-pad">
              <p className="section-title">本地数据</p>
              <div className="stat-grid">
                {[
                  { label: "词条", value: stats?.words ?? words.length },
                  { label: "文献", value: stats?.papers ?? papers.length },
                  { label: "批注", value: stats?.annotations ?? "—" },
                  { label: "AI 会话", value: stats?.conversations ?? "—" }
                ].map((item) => (
                  <div key={item.label} className="stat">
                    <span>{item.label}</span>
                    <strong>{item.value}</strong>
                  </div>
                ))}
              </div>
            </div>

            <div className="sheet sheet-pad">
              <p className="section-title">备份与恢复</p>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                轻量备份保存词库、文献列表、进度、批注和会话。完整备份还保存 PDF 文件与索引。密钥和登录凭据留在本机。
              </p>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <button type="button" className="btn" onClick={() => startBackup(true)} disabled={backupBusy}>轻量备份</button>
                <button type="button" className="btn btn-primary" onClick={() => startBackup(false)} disabled={backupBusy}>完整备份</button>
              </div>
              {backupProgress ? <p className="mt-2 text-ui-sm" role="status">{backupProgress}</p> : null}
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button type="button" className="btn" onClick={() => restoreRef.current?.click()} disabled={backupBusy}>
                  恢复 JSON
                </button>
                <button type="button" className="btn" onClick={() => folderRestoreRef.current?.click()} disabled={backupBusy}>
                  恢复文件夹
                </button>
                <button type="button" className="btn" onClick={() => setPendingRestore({ kind: "recover" })} disabled={backupBusy}>恢复上次数据</button>
              </div>
              <input
                ref={restoreRef}
                type="file"
                accept="application/json,.json"
                hidden
                onChange={handleRestore}
              />
              <input ref={folderRestoreRef} type="file" webkitdirectory="" hidden onChange={handleFolderRestore} />
              <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
                恢复前请关闭其它 LexiLoop 页面，避免同时写入。
              </p>
            </div>
            <Modal open={Boolean(pendingRestore)} title="恢复备份" onClose={() => { if (!backupBusy) setPendingRestore(null); }}
              footer={<>
                <button type="button" className="btn" disabled={backupBusy} onClick={() => setPendingRestore(null)}>取消</button>
                <button type="button" className="btn btn-danger" disabled={backupBusy} onClick={confirmRestore}>{backupBusy ? "正在恢复" : "确认恢复"}</button>
              </>}>
              <p className="text-ui leading-relaxed">{pendingRestore?.kind === "recover"
                ? "恢复到上次导入前的快照会替换之后新增的数据。"
                : "备份数据会替换相应的本地数据。导入前会保存当前数据的恢复快照。"}</p>
            </Modal>
          </div>
        ) : null}
      </div>

      <Modal
        open={ccSwitch.open}
        title="从 CC Switch 导入"
        subtitle="只读取本机 CC Switch 的 API 供应商，不读取订阅账号的登录凭据。"
        width={400}
        onClose={() => setCcSwitch(current => ({ ...current, open: false }))}
        footer={(
          <>
            <button type="button" className="btn" onClick={() => setCcSwitch(current => ({ ...current, open: false }))}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={ccSwitch.busy || !ccSwitch.selected.length}
              onClick={importFromCcSwitch}
            >
              {ccSwitch.busy ? "导入中…" : `导入 ${ccSwitch.selected.length} 条`}
            </button>
          </>
        )}
      >
        {ccSwitch.loading ? (
          <Spinner label="正在读取 CC Switch" />
        ) : ccSwitch.error || ccSwitch.missing ? (
          <p className="py-3 text-ui-sm leading-relaxed text-muted-foreground">
            {ccSwitch.error || "没有找到 CC Switch 数据库（~/.cc-switch/cc-switch.db），或本机辅助程序尚未连接。"}
          </p>
        ) : !ccSwitch.items.length ? (
          <p className="py-3 text-ui-sm text-muted-foreground">CC Switch 里没有可导入的 API 供应商。</p>
        ) : (
          <div className="sheet">
            {ccSwitch.items.map((item) => {
              const key = ccSwitchKey(item);
              const disabled = Boolean(item.skip);
              return (
                <label
                  key={key}
                  className={`pref-row items-start ${disabled ? "opacity-60" : "cursor-pointer"}`}
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 accent-[var(--primary)]"
                    disabled={disabled}
                    checked={!disabled && ccSwitch.selected.includes(key)}
                    onChange={() => toggleCcSwitch(key)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-ui font-medium text-foreground">{item.name}</span>
                      {item.protocol ? (
                        <span className="chip shrink-0">
                          {PROTOCOLS.find(option => option.value === item.protocol)?.label || item.protocol}
                        </span>
                      ) : null}
                    </span>
                    <span className="mono mt-0.5 block break-all text-[11px] leading-relaxed text-muted-foreground">
                      {disabled
                        ? item.skip
                        : [item.endpoint, item.maskedKey, item.model].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </Modal>
    </div>
  );
}
