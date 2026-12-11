/**
 * Settings: Appearance, Git, AI. Keys and the GitHub token are written to the
 * OS keychain by the backend and never come back to this page; only whether
 * one is saved.
 */
import { FEATURES } from '@shards/intake';
import type { Backend, Model, SecretStatus, Settings, UsageSummary } from '../backend/types';
import { button, clear, h, iconButton, message, pill, rangeInput, segmented, switchInput } from './dom';
import type { IconName } from './icons';

type Tab = 'appearance' | 'git' | 'ai';

export interface SettingsContext {
  backend: Backend;
  settings: Settings;
  apply(settings: Settings): void;
  log(level: 'info' | 'warn' | 'error', text: string): void;
}

const usd = (v: number) => (v < 0.01 && v > 0 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);
const per = (v: number) => (v === 0 ? '—' : v < 0.1 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`);

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const TABS: { id: Tab; label: string; icon: IconName; lede: string }[] = [
  { id: 'appearance', label: 'Appearance', icon: 'palette', lede: 'How the editor looks. Each shard keeps its own background.' },
  { id: 'git', label: 'Git', icon: 'branch', lede: 'Who commits are made as, and the GitHub account projects are published to.' },
  { id: 'ai', label: 'AI', icon: 'sparkle', lede: 'Keys, the model for each job, and what the calls have cost.' },
];

/** One settings row: a label (and a line of help) on the left, the control on the right. */
function frow(label: string, help: string | null, control: Node | (Node | null)[], cls = ''): HTMLElement {
  return h(
    'div',
    { class: `frow${cls ? ` ${cls}` : ''}` },
    h('div', { class: 'frow-label' }, h('strong', {}, label), help ? h('small', {}, help) : null),
    h('div', { class: 'frow-control' }, control),
  );
}

function sect(title: string, ...rows: (Node | null)[]): HTMLElement {
  return h('section', { class: 'sect' }, h('h3', {}, title), rows);
}

export async function openSettings(ctx: SettingsContext, start: Tab = 'appearance'): Promise<void> {
  const dialog = h('dialog', { class: 'modal settings', 'aria-label': 'Settings' });
  document.body.append(dialog);
  let tab: Tab = start;
  let settings = structuredClone(ctx.settings);
  let secrets: SecretStatus = await ctx.backend.secretStatus();
  const catalog: Model[] = await ctx.backend.aiCatalog();
  let usage: UsageSummary | null = null;
  let scrollTop = 0;

  const save = async () => {
    await ctx.backend.saveSettings(settings);
    ctx.apply(settings);
  };

  const render = () => {
    const main = dialog.querySelector('.settings-main');
    scrollTop = main?.scrollTop ?? 0;
    const info = TABS.find((t) => t.id === tab)!;
    const nav = h(
      'nav',
      { class: 'settings-nav', role: 'tablist', 'aria-label': 'Settings sections' },
      h('div', { class: 'settings-title' }, 'Settings'),
      TABS.map((t) =>
        button(
          t.label,
          () => {
            if (tab === t.id) return;
            tab = t.id;
            render();
            dialog.querySelector('.settings-main')!.scrollTop = 0;
          },
          { role: 'tab', 'aria-selected': t.id === tab, class: t.id === tab ? 'on' : '' },
          t.icon,
        ),
      ),
    );
    const body = tab === 'appearance' ? appearance() : tab === 'git' ? git() : ai();
    clear(
      dialog,
      nav,
      h(
        'div',
        { class: 'settings-main' },
        iconButton('close', 'Close', () => dialog.close(), { class: 'settings-close' }),
        h('div', { class: 'settings-body', role: 'tabpanel' }, h('h2', {}, info.label), h('p', { class: 'lede' }, info.lede), body),
      ),
    );
    dialog.querySelector('.settings-main')!.scrollTop = scrollTop;
  };

  const appearance = () =>
    h(
      'div',
      {},
      sect(
        'Theme',
        frow(
          'Colour scheme',
          'Same as the system follows macOS as it changes.',
          segmented({
            label: 'Colour scheme',
            value: settings.appearance.theme,
            options: [
              ['system', 'System'],
              ['dark', 'Dark'],
              ['light', 'Light'],
            ],
            onChange: (v) => {
              settings.appearance.theme = v;
              void save();
            },
          }),
        ),
      ),
      sect(
        'Text',
        frow(
          'Text size',
          'Applies to panels, inspector and console.',
          rangeInput({
            label: 'Text size',
            value: settings.appearance.fontSize,
            min: 11,
            max: 18,
            step: 1,
            format: (v) => `${v} px`,
            onInput: (v) => ctx.apply({ ...settings, appearance: { ...settings.appearance, fontSize: v } }),
            onCommit: (v) => {
              settings.appearance.fontSize = v;
              void save();
            },
          }),
        ),
      ),
    );

  const git = () => {
    const nameInput = h('input', { type: 'text', value: settings.git.name, placeholder: 'From your git config', autocomplete: 'off', spellcheck: false, 'aria-label': 'Commit name' });
    nameInput.addEventListener('change', () => {
      settings.git.name = nameInput.value;
      void save();
    });
    const emailInput = h('input', { type: 'text', value: settings.git.email, placeholder: 'From your git config', autocomplete: 'off', spellcheck: false, 'aria-label': 'Commit email' });
    emailInput.addEventListener('change', () => {
      settings.git.email = emailInput.value;
      void save();
    });

    const token = h('input', { type: 'password', placeholder: 'github_pat_…', autocomplete: 'off', 'aria-label': 'GitHub token' });
    const msg = h('span', { class: 'msg muted' }, '');
    const signIn = async () => {
      msg.className = 'msg muted';
      msg.textContent = 'Checking…';
      try {
        const login = await ctx.backend.githubSignIn(token.value);
        settings.git.githubLogin = login;
        secrets = await ctx.backend.secretStatus();
        render();
      } catch (e) {
        msg.textContent = message(e);
        msg.className = 'msg error';
      }
    };
    token.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void signIn();
    });
    const login = settings.git.githubLogin || '(unknown)';
    const account = secrets.github
      ? h(
          'div',
          { class: 'account' },
          h('span', { class: 'avatar' }, login.slice(0, 1)),
          h('span', { class: 'who' }, h('strong', {}, login), h('small', {}, 'Token saved in the system keychain')),
          button('Sign out', async () => {
            await ctx.backend.githubSignOut();
            settings.git.githubLogin = '';
            secrets = await ctx.backend.secretStatus();
            render();
          }, { class: 'small' }),
        )
      : h('div', { class: 'keybox' }, h('div', { class: 'keybox-input' }, token, button('Sign in', () => void signIn(), { class: 'primary' })), h('div', { class: 'keybox-meta' }, msg));

    return h(
      'div',
      {},
      sect(
        'Commits',
        frow('Name', 'Left empty: your git config, else your GitHub login.', nameInput),
        frow('Email', 'Left empty: your git config, else your GitHub no-reply address.', emailInput),
      ),
      sect(
        'GitHub',
        frow('Account', secrets.github ? null : 'A fine-grained personal access token.', account, 'top'),
        h(
          'p',
          { class: 'note' },
          'Token permissions. To push: Contents, read and write. To create a repository for a project and turn on its site: also Administration and Pages, read and write, on all repositories.',
        ),
      ),
    );
  };

  const keyRow = (provider: 'anthropic' | 'openai', label: string, help: string) => {
    const input = h('input', { type: 'password', placeholder: secrets[provider] ? '••••••••  saved in the keychain' : `${label} API key`, autocomplete: 'off', 'aria-label': `${label} API key` });
    const status = secrets[provider] ? pill('Saved', 'ok') : pill('Not set');
    const msg = h('span', { class: 'msg muted' }, '');
    const saveKey = async () => {
      if (!input.value.trim()) return input.focus();
      secrets = await ctx.backend.setAiKey(provider, input.value);
      render();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void saveKey();
    });
    return frow(
      label,
      help,
      h(
        'div',
        { class: 'keybox' },
        h('div', { class: 'keybox-input' }, input, button(secrets[provider] ? 'Replace' : 'Save', () => void saveKey())),
        h(
          'div',
          { class: 'keybox-meta' },
          status,
          msg,
          secrets[provider]
            ? button('Test', async () => {
                msg.className = 'msg muted';
                msg.textContent = 'Checking…';
                try {
                  await ctx.backend.checkAiKey(provider);
                  msg.textContent = 'The key works.';
                  msg.className = 'msg ok';
                } catch (e) {
                  msg.textContent = message(e);
                  msg.className = 'msg error';
                  msg.title = message(e);
                }
              }, { class: 'ghost small' })
            : null,
          secrets[provider]
            ? button('Remove', async () => {
                secrets = await ctx.backend.setAiKey(provider, '');
                render();
              }, { class: 'ghost small danger' })
            : null,
        ),
      ),
      'top',
    );
  };

  const ai = () => {
    const featureRows = FEATURES.map((f) => {
      const a = settings.ai.features[f.id] ?? { provider: 'anthropic', model: '' };
      const kind = f.id === 'transcription' ? 'transcribe' : f.id === 'embedding' ? 'embed' : 'chat';
      const options = catalog.filter((m) => m.kind === kind && (f.id !== 'analysis.vision' || m.vision));
      const current = options.find((m) => m.provider === a.provider && m.id === a.model);
      const value = `${a.provider}:${a.model}`;
      const keyMissing = current && current.provider !== 'local' && !secrets[current.provider as 'anthropic' | 'openai'];
      const modelSelect = h(
        'select',
        {
          'aria-label': `Model for ${f.label}`,
          onchange: (e: Event) => {
            const [provider, ...rest] = (e.target as HTMLSelectElement).value.split(':');
            const model = catalog.find((m) => m.provider === provider && m.id === rest.join(':'));
            settings.ai.features[f.id] = { provider: provider as 'anthropic', model: rest.join(':'), effort: model?.effort ? a.effort ?? 'medium' : undefined };
            void save().then(render);
          },
        },
        ['anthropic', 'openai', 'local'].map((pr) => {
          const ms = options.filter((m) => m.provider === pr);
          return ms.length ? h('optgroup', { label: { anthropic: 'Anthropic', openai: 'OpenAI', local: 'On this computer' }[pr]! }, ms.map((m) => h('option', { value: `${m.provider}:${m.id}`, selected: `${m.provider}:${m.id}` === value }, m.label))) : null;
        }),
      );
      const effortSelect = current?.effort
        ? h(
            'select',
            {
              'aria-label': `Effort for ${f.label}`,
              title: 'How hard the model thinks: higher is slower and costs more',
              onchange: (e: Event) => {
                settings.ai.features[f.id] = { ...a, effort: (e.target as HTMLSelectElement).value };
                void save();
              },
            },
            EFFORTS.map((x) => h('option', { value: x, selected: (a.effort ?? 'medium') === x }, `${x} effort`)),
          )
        : null;
      return frow(
        f.label,
        f.help,
        h(
          'div',
          { class: 'model-pick' },
          h('div', { class: 'selects' }, modelSelect, effortSelect),
          h('small', {}, current ? priceLine(current) : 'Unknown model'),
          current?.note ? h('small', { class: 'note-line' }, current.note) : null,
          keyMissing ? h('small', { class: 'warn' }, `Needs an ${current.provider === 'openai' ? 'OpenAI' : 'Anthropic'} key; until then the local fallback is used.`) : null,
        ),
        'top',
      );
    });
    const usageBlock = h('div', { class: 'usage' }, usage ? usageView(usage) : h('p', { class: 'muted' }, 'Loading…'));
    if (!usage) {
      void ctx.backend.aiUsage().then((u) => {
        usage = u;
        clear(usageBlock, usageView(u));
      });
    }
    const local = Object.values(settings.ai.features).some((a) => a.provider === 'local');
    const pathInput = (value: string, placeholder: string, label: string, set: (v: string) => void) => {
      const el = h('input', { type: 'text', value, placeholder, autocomplete: 'off', spellcheck: false, 'aria-label': label });
      el.addEventListener('change', () => {
        set(el.value);
        void save();
      });
      return el;
    };
    return h(
      'div',
      {},
      sect(
        'Keys',
        keyRow('anthropic', 'Anthropic', 'Claude, for text and image analysis and edit requests.'),
        keyRow('openai', 'OpenAI', 'Transcription and embeddings; it can also do analysis.'),
        h('p', { class: 'note' }, 'Keys are stored in the system keychain, and every AI call is made by the app itself, never by this page. Claude has no audio input and no embeddings, so those use OpenAI or a model on this computer.'),
      ),
      sect('Models', ...featureRows),
      sect(
        'Library',
        frow(
          'Analyse on import',
          'Analyse files as soon as they are added to the library.',
          switchInput({
            label: 'Analyse on import',
            checked: settings.ai.autoAnalyze,
            onChange: (v) => {
              settings.ai.autoAnalyze = v;
              void save();
            },
          }),
        ),
        local ? frow('whisper-cli', 'The whisper.cpp program.', pathInput(settings.ai.whisperCli, '/opt/homebrew/bin/whisper-cli', 'whisper-cli path', (v) => (settings.ai.whisperCli = v))) : null,
        local ? frow('Model file', 'A ggml model for whisper.cpp.', pathInput(settings.ai.whisperModel, '…/ggml-base.en.bin', 'whisper model path', (v) => (settings.ai.whisperModel = v))) : null,
      ),
      sect('Spent', usageBlock),
      h(
        'details',
        { class: 'disclose' },
        h('summary', {}, 'Prices used'),
        h('p', { class: 'note' }, 'US dollars per million tokens (per minute for transcription), as the providers published them on 11 December 2026. Spend is computed from these at the time of each call.'),
        h(
          'table',
          { class: 'plain' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Model'), h('th', { class: 'num' }, 'Input'), h('th', { class: 'num' }, 'Cached'), h('th', { class: 'num' }, 'Output'))),
          h(
            'tbody',
            {},
            catalog.map((m) =>
              h(
                'tr',
                {},
                h('td', {}, m.label),
                m.kind === 'transcribe'
                  ? h('td', { colspan: 3, class: 'num' }, m.perMinute ? `${per(m.perMinute)} / minute` : 'free (local)')
                  : [h('td', { class: 'num' }, per(m.input)), h('td', { class: 'num' }, per(m.cachedInput)), h('td', { class: 'num' }, per(m.output))],
              ),
            ),
          ),
        ),
      ),
    );
  };

  render();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
  (dialog.querySelector('.settings-nav button.on') as HTMLButtonElement | null)?.focus();
}

function priceLine(m: Model): string {
  if (m.kind === 'transcribe') return m.perMinute ? `${per(m.perMinute)} a minute${m.timestamps ? ', timestamps' : ''}` : 'Free, on this computer';
  if (m.kind === 'embed') return `${per(m.input)} per million tokens`;
  const long = m.longContext ? `; above ${Math.round(m.longContext / 1000)}K input: ${per(m.longInput)} / ${per(m.longOutput)}` : '';
  return `${per(m.input)} in / ${per(m.output)} out per million tokens${long}`;
}

function usageView(u: UsageSummary): HTMLElement {
  const rows = (o: Record<string, number>) =>
    Object.entries(o)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => h('tr', {}, h('td', {}, k), h('td', { class: 'num' }, usd(v))));
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'stats' },
      h('div', { class: 'stat' }, h('b', {}, usd(u.totalUsd)), h('span', {}, u.since ? `since ${new Date(u.since).toLocaleDateString()}` : 'in total')),
      h('div', { class: 'stat' }, h('b', {}, usd(u.monthUsd)), h('span', {}, 'this month')),
      h('div', { class: 'stat' }, h('b', {}, String(u.calls)), h('span', {}, `call${u.calls === 1 ? '' : 's'}`)),
    ),
    u.calls
      ? h(
          'div',
          { class: 'usage-tables' },
          h('table', { class: 'plain' }, h('thead', {}, h('tr', {}, h('th', {}, 'By feature'), h('th', { class: 'num' }, ''))), h('tbody', {}, rows(u.byFeature))),
          h('table', { class: 'plain' }, h('thead', {}, h('tr', {}, h('th', {}, 'By model'), h('th', { class: 'num' }, ''))), h('tbody', {}, rows(u.byModel))),
        )
      : h('p', { class: 'note' }, 'No AI calls yet.'),
  );
}
