/** 设置页：目录、引擎包、Python/浏览器、抓取参数、登录与自检。 */
import type { AppSettings, PackInfo } from '../../shared/contracts.js';
import { api } from '../api.js';
import { el, on } from '../dom.js';
import type { AppState } from '../store.js';
import type { ViewContext, ViewInstance } from '../main.js';

export function mountSettingsView(ctx: ViewContext): ViewInstance {
  const root = el('section', { class: 'view view-scroll' });
  const basicsCard = el('div', { class: 'card' });
  const engineCard = el('div', { class: 'card' });
  const packsCard = el('div', { class: 'card' });
  const aboutCard = el('div', { class: 'card' });
  root.append(basicsCard, engineCard, packsCard, aboutCard);

  let form: AppSettings | null = null;
  let authInfo: { loggedIn: boolean; name: string } | null = null;
  let selftest: { ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> } | null = null;
  let packs: PackInfo[] = [];
  let rendered = false;

  function renderBasics(state: AppState): void {
    const settings = form ?? state.info?.settings;
    if (!settings) return;
    form = { ...settings };

    const field = (
      label: string,
      key: keyof AppSettings,
      type: 'text' | 'number' | 'checkbox' | 'select' = 'text',
      options?: Array<{ value: string; label: string }>,
      hint?: string,
    ): HTMLElement => {
      const value = form?.[key];
      let input: HTMLInputElement | HTMLSelectElement;
      if (type === 'checkbox') {
        const checkbox = el('input', { type: 'checkbox', checked: value ? true : undefined });
        on(checkbox, 'change', () => {
          form = { ...(form as AppSettings), [key]: checkbox.checked };
        });
        input = checkbox;
      } else if (type === 'select') {
        const select = el(
          'select',
          { class: 'select sm' },
          ...(options ?? []).map((option) =>
            el('option', { value: option.value, selected: String(value) === option.value }, option.label),
          ),
        );
        on(select, 'change', () => {
          form = { ...(form as AppSettings), [key]: select.value as never };
        });
        input = select;
      } else {
        const text = el('input', {
          class: 'input sm',
          type: type === 'number' ? 'number' : 'text',
          value: value === undefined || value === null ? '' : String(value),
          style: 'width:220px',
        });
        on(text, 'change', () => {
          form = {
            ...(form as AppSettings),
            [key]: type === 'number' ? Number(text.value) : text.value,
          } as AppSettings;
        });
        input = text;
      }
      const wrapper = el('div', { class: 'field' }, el('label', {}, label), input);
      if (hint) wrapper.append(el('span', { class: 'hint' }, hint));
      return wrapper;
    };

    const cookieArea = el('textarea', {
      class: 'textarea',
      style: 'min-height:64px',
      placeholder: 'z_c0=...; d_c0=...; _xsrf=...',
      spellcheck: 'false',
    });
    cookieArea.value = form?.cookie ?? '';
    on(cookieArea, 'input', () => {
      form = { ...(form as AppSettings), cookie: cookieArea.value.trim() };
    });

    const signerInput = el('input', {
      class: 'input sm',
      type: 'text',
      style: 'width:420px',
      placeholder: '例如：node ./signer.mjs 或 python ./sign.py',
      value: form?.signerCmd ?? '',
    });
    on(signerInput, 'change', () => {
      form = { ...(form as AppSettings), signerCmd: signerInput.value.trim() };
    });

    // ---------- 目录（数据 / 产物，都可自定义）
    const pathRow = (
      label: string,
      key: 'dataDir' | 'outputDir',
      hint: string,
      current: string,
    ): HTMLElement => {
      const input = el('input', {
        class: 'input sm',
        type: 'text',
        style: 'width:420px',
        value: current,
        placeholder: key === 'outputDir' ? '留空 = 数据目录下的 output' : '应用数据目录',
      });
      on(input, 'change', () => {
        form = { ...(form as AppSettings), [key]: input.value.trim() } as AppSettings;
      });

      const checkButton = el('button', { class: 'btn xs' }, '检查');
      on(checkButton, 'click', async () => {
        const target = input.value.trim() || current;
        try {
          const result = await api.checkDir(target, key === 'dataDir' ? 'data' : 'output');
          ctx.toast(`目录可用：${result.path}` , 'info');
          input.dataset.checked = 'ok';
        } catch (error) {
          ctx.toast((error as Error).message, 'error');
        }
      });

      const openButton = el('button', { class: 'btn xs' }, '打开');
      on(openButton, 'click', async () => {
        const target = input.value.trim() || current;
        try {
          await api.openPath(target);
        } catch (error) {
          ctx.toast(`打不开（可能还不存在）：${(error as Error).message}`, 'warn');
        }
      });

      return el(
        'div',
        { class: 'field' },
        el('label', {}, label),
        el('div', { class: 'row' }, input, checkButton, openButton),
        el('span', { class: 'hint' }, hint),
      );
    };

    basicsCard.replaceChildren(
      el(
        'div',
        { class: 'card-head' },
        el('h2', {}, '基础设置'),
        el('div', { class: 'spacer' }),
        el('span', { class: 'chip' }, `数据目录 ${state.info?.dataDir ?? ''}`),
        buildButton('保存设置', 'primary', async () => {
          if (!form) return;
          try {
            const saved = await api.saveSettings(form);
            form = saved.settings;
            ctx.toast(
              saved.requiresRestart
                ? '设置已保存；数据目录改动需重启工作台才生效（设置与任务已迁移到新目录）'
                : '设置已保存',
              saved.requiresRestart ? 'warn' : 'info',
            );
            await ctx.refresh();
            render(state);
          } catch (error) {
            ctx.toast((error as Error).message, 'error');
          }
        }),
      ),
      el(
        'div',
        { class: 'grid-2', style: 'margin-bottom:12px' },
        pathRow(
          '应用数据目录（设置 / 任务 / 日志 / 登录态）',
          'dataDir',
          '改这里需要重启工作台；保存时会把设置与任务清单预先写到新目录，重启后照旧可用',
          form?.dataDir ?? state.info?.dataDir ?? '',
        ),
        pathRow(
          '作品目录（书库 + 抓取缓存）',
          'outputDir',
          '立即生效。所有书、正文图片与抓取缓存都落在这里；留空则用「数据目录/output」',
          form?.outputDir ?? state.info?.outputDir ?? '',
        ),
      ),
      el('div', { class: 'grid-3' },
        field('Python 解释器', 'pythonPath', 'text', undefined, '引擎包用它，默认 python / python3'),
        field('Chrome / Edge 路径', 'chromePath', 'text', undefined, '留空自动探测；用 HTTP 模式可完全不装'),
        field('抓取方式', 'fetchDriver', 'select', [
          { value: 'auto', label: '自动（有 Cookie 优先免 Chrome）' },
          { value: 'http', label: 'HTTP + Cookie（完全免 Chrome）' },
          { value: 'browser', label: '浏览器（Chrome 自动化）' },
        ]),
        field('浏览器调试端口', 'chromeDebugPort', 'number', undefined, '与雪球插件错开（雪球 9222）'),
        field('请求间隔（秒）', 'requestDelay', 'number', undefined, '越小越快，越容易被风控'),
        field('正文并发', 'detailConcurrency', 'number', undefined, '1 最稳'),
        field('图片并发', 'imageConcurrency', 'number', undefined, '下载图片的并发数'),
        field('默认图片档位', 'defaultImageMode', 'select', [
          { value: 'original', label: '原图（默认）' },
          { value: 'hd', label: '高清' },
          { value: 'none', label: '无图' },
        ]),
        field('界面主题', 'theme', 'select', [
          { value: 'light', label: '浅色' },
          { value: 'dark', label: '深色' },
        ]),
        field('完成后自动提示', 'openOutputOnFinish', 'checkbox'),
      ),
      el('div', { class: 'field', style: 'margin-top:12px' },
        el('label', {}, '知乎 Cookie（HTTP 模式用，免装 Chrome）'),
        cookieArea,
        el('span', { class: 'hint' }, '在浏览器打开知乎 → F12 → Network → 任意请求 → 复制 Request Headers 里的 Cookie 整串（需含 z_c0、d_c0）'),
      ),
      el('div', { class: 'field', style: 'margin-top:8px' },
        el('label', {}, '签名器命令（可选）'),
        signerInput,
        el('span', { class: 'hint' }, '深分页或评论接口被拦时可挂任意可执行程序：stdin 收 {d_c0,url}，stdout 输出 x-zse-96'),
      ),
    );
  }

  function renderEngine(state: AppState): void {
    const status = authInfo
      ? el('span', { class: `chip ${authInfo.loggedIn ? 'ok' : 'warn'}` }, authInfo.loggedIn ? `已登录：${authInfo.name}` : '未登录')
      : el('span', { class: 'chip' }, '未检查');

    const checks = selftest
      ? el(
          'div',
          { style: 'margin-top:10px' },
          ...selftest.checks.map((check) =>
            el(
              'div',
              { class: 'row', style: 'border-bottom:1px solid var(--border);padding:4px 0' },
              el('span', { class: `chip ${check.ok ? 'ok' : 'error'}` }, check.ok ? '✓' : '✗'),
              el('strong', { style: 'min-width:120px' }, check.name),
              el('span', { class: 'small muted ellipsis' }, check.detail),
            ),
          ),
        )
      : null;

    engineCard.replaceChildren(
      el(
        'div',
        { class: 'card-head' },
        el('h2', {}, '登录与引擎自检'),
        status,
        el('div', { class: 'spacer' }),
        buildButton('检查登录态', '', async () => {
          try {
            authInfo = await api.authStatus();
            ctx.toast(authInfo.loggedIn ? `已登录：${authInfo.name}` : '未登录', authInfo.loggedIn ? 'info' : 'warn');
            render(state);
          } catch (error) {
            ctx.toast(`检查失败：${(error as Error).message}`, 'error');
          }
        }),
        buildButton('登录知乎', 'primary', async () => {
          ctx.toast('已打开浏览器登录页，请在弹出窗口里完成登录（最多等 5 分钟）', 'info');
          try {
            authInfo = await api.login(300000);
            ctx.toast(authInfo.loggedIn ? `登录成功：${authInfo.name}` : '未检测到登录态', authInfo.loggedIn ? 'info' : 'warn');
            render(state);
          } catch (error) {
            ctx.toast(`登录失败：${(error as Error).message}`, 'error');
          }
        }),
        buildButton('离线自检', '', async () => {
          try {
            selftest = await api.selftest();
            ctx.toast(selftest.ok ? '自检通过' : '自检有未通过项', selftest.ok ? 'info' : 'warn');
            render(state);
          } catch (error) {
            ctx.toast(`自检失败：${(error as Error).message}`, 'error');
          }
        }),
      ),
      el(
        'div',
        { class: 'small muted' },
        '登录态保存在数据目录下的 browser-profile 里，一次登录长期有效；换机器或清 cookie 后重新登录即可。',
      ),
      checks ?? el('div', {}),
    );
  }

  function renderPacks(state: AppState): void {
    const cards = packs.map((pack) =>
      el(
        'div',
        { style: 'border:1px solid var(--border);border-radius:9px;padding:10px 12px;margin-bottom:10px' },
        el(
          'div',
          { class: 'row', style: 'justify-content:space-between' },
          el('strong', {}, `${pack.name} v${pack.version}`),
          el('span', { class: `chip ${pack.available ? 'ok' : 'warn'}` }, pack.available ? '就绪' : `缺少：${pack.probe.missing.join('、')}`),
        ),
        el('div', { class: 'small muted' }, pack.description ?? ''),
        el(
          'div',
          { class: 'small muted' },
          `抓取源：${pack.capabilities.sources.join('、')} · 能力：${pack.capabilities.features.join('、')}`,
        ),
        el('div', { class: 'small muted ellipsis' }, pack.dir),
        pack.probe.pythonVersion ? el('div', { class: 'small muted' }, `Python ${pack.probe.pythonVersion} · ${pack.probe.python ?? ''}`) : null,
      ),
    );

    const packSelect = el(
      'select',
      { class: 'select sm' },
      el('option', { value: '', selected: !(state.info?.settings.activePackId ?? '') }, '自动（优先真实引擎）'),
      ...packs.map((pack) =>
        el(
          'option',
          { value: pack.id, selected: state.info?.settings.activePackId === pack.id },
          `${pack.id}${pack.available ? '' : '（未就绪）'}`,
        ),
      ),
    );
    on(packSelect, 'change', async () => {
      try {
        await api.saveSettings({ activePackId: packSelect.value });
        ctx.toast(packSelect.value ? `已切换到引擎包 ${packSelect.value}` : '已恢复自动选择引擎包', 'info');
        await ctx.refresh();
      } catch (error) {
        ctx.toast((error as Error).message, 'error');
      }
    });

    packsCard.replaceChildren(
      el(
        'div',
        { class: 'card-head' },
        el('h2', {}, `引擎包（${packs.length}）`),
        el('div', { class: 'row' }, el('span', { class: 'small muted' }, '当前引擎'), packSelect),
        el('div', { class: 'spacer' }),
        el('span', { class: 'small muted' }, 'packs/ 与数据目录/packs/ 都会被发现，放一个新目录就能接入'),
      ),
      ...(cards.length ? cards : [el('div', { class: 'empty' }, '没有发现引擎包：packs/zhihu-spyder/pack.json 是否存在？')]),
    );
    void state;
  }

  function renderAbout(state: AppState): void {
    const info = state.info;
    aboutCard.replaceChildren(
      el('div', { class: 'card-head' }, el('h2', {}, '关于与诊断')),
      el(
        'div',
        { class: 'grid-2' },
        el(
          'div',
          {},
          el('div', { class: 'small muted' }, `版本 ${info?.version ?? '-'} · Node ${info?.node ?? '-'} · ${info?.platform ?? '-'}`),
          el('div', { class: 'small muted ellipsis' }, `数据目录：${info?.dataDir ?? '-'}`),
          el('div', { class: 'small muted ellipsis' }, `输出目录：${info?.outputDir ?? '-'}`),
        ),
        el(
          'div',
          { class: 'row', style: 'justify-content:flex-end' },
          buildButton('打开数据目录', '', async () => {
            try {
              await api.openPath(info?.dataDir ?? '');
            } catch (error) {
              ctx.toast((error as Error).message, 'error');
            }
          }),
          buildButton('导出诊断信息', '', async () => {
            try {
              const result = await api.diagnostics();
              ctx.toast(`已导出：${result.path}`, 'info');
            } catch (error) {
              ctx.toast((error as Error).message, 'error');
            }
          }),
        ),
      ),
    );
  }

  function render(state?: AppState): void {
    const current = state ?? currentState();
    if (!current) return;
    packs = current.info?.packs ?? packs;
    renderBasics(current);
    renderEngine(current);
    renderPacks(current);
    renderAbout(current);
    rendered = true;
  }

  function currentState(): AppState | null {
    const holder = (window as unknown as { __studio?: { store: { state: AppState } } }).__studio;
    return holder?.store.state ?? null;
  }

  void (async () => {
    try {
      authInfo = await api.authStatus();
    } catch {
      authInfo = null;
    }
    render();
  })();

  return {
    root,
    update(state: AppState) {
      if (!rendered) render(state);
    },
  };
}

function buildButton(label: string, variant: string, handler: () => void | Promise<void>): HTMLElement {
  const cls = variant === 'primary' ? 'btn sm primary' : 'btn sm';
  const button = el('button', { class: cls }, label);
  on(button, 'click', () => {
    void handler();
  });
  return button;
}
