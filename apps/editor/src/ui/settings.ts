/**
 * Settings: Appearance, Git, AI. Keys and the GitHub token are written to the
 * OS keychain by the backend and never come back to this page; only whether
 * one is saved.
 */
import { FEATURES } from '@shards/intake';
import type { Backend, Model, SecretStatus, Settings, UsageSummary } from '../backend/types';
import { button, checkbox, clear, h, message, select, textInput } from './dom';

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

export async function openSettings(ctx: SettingsContext, start: Tab = 'appearance'): Promise<void> {
  const dialog = h('dialog', { class: 'modal settings', 'aria-label': 'Settings' });
  document.body.append(dialog);
  let tab: Tab = start;
  let settings = structuredClone(ctx.settings);
  let secrets: SecretStatus = await ctx.backend.secretStatus();
  const catalog: Model[] = await ctx.backend.aiCatalog();
  let usage: UsageSummary | null = null;

  const save = async () => {
    await ctx.backend.saveSettings(settings);
    ctx.apply(settings);
  };

  const render = () => {
    const tabs = (['appearance', 'git', 'ai'] as Tab[]).map((t) =>
      button({ appearance: 'Appearance', git: 'Git', ai: 'AI' }[t], () => {
        tab = t;
        render();
      }, { role: 'tab', 'aria-selected': t === tab, class: t === tab ? 'on' : '' }),
    );
    const body = tab === 'appearance' ? appearance() : tab === 'git' ? git() : ai();
    clear(
      dialog,
      h('header', {}, h('h2', {}, 'Settings'), h('nav', { role: 'tablist' }, tabs), button('×', () => dialog.close(), { class: 'icon', 'aria-label': 'Close' })),
      h('div', { class: 'modal-body' }, body),
    );
  };

  const appearance = () =>
    h(
      'div',
      { class: 'form' },
      select({
        label: 'Theme',
        value: settings.appearance.theme,
        options: [['system', 'Same as the system'], ['dark', 'Dark'], ['light', 'Light']],
        onChange: (v) => {
          settings.appearance.theme = v as Settings['appearance']['theme'];
          void save();
        },
      }),
      select({
        label: 'Text size',
        value: String(settings.appearance.fontSize),
        options: ['11', '12', '13', '14', '15', '16', '18'].map((s) => [s, `${s} px`] as [string, string]),
        onChange: (v) => {
          settings.appearance.fontSize = Number(v);
          void save();
        },
      }),
    );

  const git = () => {
    const token = h('input', { type: 'password', placeholder: secrets.github ? 'Saved in the keychain' : 'github_pat_…', autocomplete: 'off', 'aria-label': 'GitHub token' });
    const status = h('p', { class: 'muted' }, secrets.github ? `Signed in as ${settings.git.githubLogin || '(unknown)'}. The token is in the system keychain.` : 'Not signed in.');
    return h(
      'div',
      { class: 'form' },
      h('h3', {}, 'Commits'),
      textInput({
        label: 'Name',
        value: settings.git.name,
        placeholder: 'From your git config, else your GitHub login',
        onChange: (v) => {
          settings.git.name = v;
          void save();
        },
      }),
      textInput({
        label: 'Email',
        value: settings.git.email,
        placeholder: 'From your git config, else your GitHub no-reply address',
        onChange: (v) => {
          settings.git.email = v;
          void save();
        },
      }),
      h('h3', {}, 'GitHub'),
      status,
      h(
        'p',
        { class: 'muted small' },
        'A fine-grained personal access token. To push: Contents read and write. To create a repository for a project and turn on its site: also Administration and Pages, read and write, on all repositories.',
      ),
      h(
        'div',
        { class: 'row' },
        token,
        button('Sign in', async () => {
          try {
            const login = await ctx.backend.githubSignIn(token.value);
            settings.git.githubLogin = login;
            secrets = await ctx.backend.secretStatus();
            render();
          } catch (e) {
            status.textContent = message(e);
            status.className = 'error';
          }
        }, { class: 'primary' }),
        secrets.github
          ? button('Sign out', async () => {
              await ctx.backend.githubSignOut();
              settings.git.githubLogin = '';
              secrets = await ctx.backend.secretStatus();
              render();
            })
          : null,
      ),
    );
  };

  const keyRow = (provider: 'anthropic' | 'openai', label: string) => {
    const input = h('input', { type: 'password', placeholder: secrets[provider] ? 'Saved in the keychain' : `${label} API key`, autocomplete: 'off', 'aria-label': `${label} API key` });
    const note = h('span', { class: 'muted small' }, secrets[provider] ? 'Saved' : 'Not set');
    return h(
      'div',
      { class: 'key-row' },
      h('span', { class: 'key-label' }, label),
      input,
      button('Save', async () => {
        secrets = await ctx.backend.setAiKey(provider, input.value);
        render();
      }),
      secrets[provider]
        ? button('Test', async () => {
            note.textContent = 'Checking…';
            try {
              await ctx.backend.checkAiKey(provider);
              note.textContent = 'Works';
              note.className = 'ok small';
            } catch (e) {
              note.textContent = message(e);
              note.className = 'error small';
            }
          })
        : null,
      secrets[provider]
        ? button('Delete', async () => {
            secrets = await ctx.backend.setAiKey(provider, '');
            render();
          }, { class: 'danger' })
        : null,
      note,
    );
  };

  const ai = () => {
    const featureRows = FEATURES.map((f) => {
      const a = settings.ai.features[f.id] ?? { provider: 'anthropic', model: '' };
      const kind = f.id === 'transcription' ? 'transcribe' : f.id === 'embedding' ? 'embed' : 'chat';
      const options = catalog.filter((m) => m.kind === kind && (f.id !== 'analysis.vision' || m.vision));
      const current = options.find((m) => m.provider === a.provider && m.id === a.model);
      const value = `${a.provider}:${a.model}`;
      return h(
        'tr',
        {},
        h('th', {}, f.label),
        h(
          'td',
          {},
          h(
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
            ['anthropic', 'openai', 'local'].map((p) => {
              const ms = options.filter((m) => m.provider === p);
              return ms.length ? h('optgroup', { label: { anthropic: 'Anthropic', openai: 'OpenAI', local: 'On this computer' }[p]! }, ms.map((m) => h('option', { value: `${m.provider}:${m.id}`, selected: `${m.provider}:${m.id}` === value }, m.label))) : null;
            }),
          ),
        ),
        h(
          'td',
          {},
          current?.effort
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
                EFFORTS.map((x) => h('option', { value: x, selected: (a.effort ?? 'medium') === x }, x)),
              )
            : null,
        ),
        h('td', { class: 'muted small' }, current ? priceLine(current) : 'Unknown model', current?.note ? h('div', {}, current.note) : null),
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
    return h(
      'div',
      { class: 'form' },
      h('h3', {}, 'Keys'),
      h('p', { class: 'muted small' }, 'Stored in the system keychain. Every AI call is made by the app itself, not by this page.'),
      keyRow('anthropic', 'Anthropic'),
      keyRow('openai', 'OpenAI'),
      h('p', { class: 'muted small' }, 'Claude has no audio input and no embeddings: transcription and embeddings use OpenAI or a model on this computer. Text and image analysis can use either.'),
      h('h3', {}, 'Models'),
      h('table', { class: 'features' }, h('tbody', {}, featureRows)),
      checkbox({
        label: 'Analyse files as soon as they are added to the library',
        checked: settings.ai.autoAnalyze,
        onChange: (v) => {
          settings.ai.autoAnalyze = v;
          void save();
        },
      }),
      local
        ? h(
            'div',
            {},
            textInput({ label: 'whisper-cli', value: settings.ai.whisperCli, placeholder: '/opt/homebrew/bin/whisper-cli', onChange: (v) => ((settings.ai.whisperCli = v), void save()) }),
            textInput({ label: 'Model file', value: settings.ai.whisperModel, placeholder: '…/ggml-base.en.bin', onChange: (v) => ((settings.ai.whisperModel = v), void save()) }),
          )
        : null,
      h('h3', {}, 'Spent'),
      usageBlock,
      h(
        'details',
        {},
        h('summary', {}, 'Prices used'),
        h('p', { class: 'muted small' }, 'US dollars per million tokens (per minute for transcription), as the providers published them on 11 December 2026. Spend is computed from these at the time of each call.'),
        h(
          'table',
          { class: 'prices' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Model'), h('th', {}, 'Input'), h('th', {}, 'Cached'), h('th', {}, 'Output'))),
          h(
            'tbody',
            {},
            catalog.map((m) =>
              h('tr', {}, h('td', {}, m.label), m.kind === 'transcribe' ? h('td', { colspan: 3 }, m.perMinute ? `${per(m.perMinute)} / minute` : 'free (local)') : [h('td', {}, per(m.input)), h('td', {}, per(m.cachedInput)), h('td', {}, per(m.output))]),
            ),
          ),
        ),
      ),
    );
  };

  render();
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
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
      .map(([k, v]) => h('tr', {}, h('td', {}, k), h('td', {}, usd(v))));
  return h(
    'div',
    {},
    h('p', {}, h('strong', {}, usd(u.totalUsd)), ` in ${u.calls} call${u.calls === 1 ? '' : 's'}`, u.since ? ` since ${new Date(u.since).toLocaleDateString()}` : '', ` · ${usd(u.monthUsd)} this month`),
    u.calls
      ? h(
          'div',
          { class: 'usage-tables' },
          h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Feature'), h('th', {}, ''))), h('tbody', {}, rows(u.byFeature))),
          h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Model'), h('th', {}, ''))), h('tbody', {}, rows(u.byModel))),
        )
      : null,
  );
}
