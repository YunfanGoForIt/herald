import { api } from '../api';
import { useApp } from '../context';
import { useAsync } from '../hooks';
import { Badge, Button, Card, ErrorNote, Field, Loading, SecretField, secretSaved, useBusy } from '../components/ui';
import { brand } from '../brand';
import { createTranslator } from '../i18n';
import messages from '../locales/settings';

const tr = createTranslator(messages);

/** Daily brief time. Not a connector, but lives with the private scene. */
export function PreferencesCard() {
  const { state, run } = useApp();
  const p = state.preferences || {};
  const [busy, wrap] = useBusy();
  return (
    <Card title={tr('preferences')} subtitle={tr('serverTime')}>
      <form
        className="form"
        key={JSON.stringify(p)}
        onSubmit={e => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void wrap(() => run(() => api.savePreferences({ briefTime: String(f.get('briefTime')) }), tr('preferencesSaved')));
        }}
      >
        <div className="form-grid">
          <Field label={tr('briefTime')} hint={tr('briefHelp', { agent: brand.agent })}>
            <input name="briefTime" type="time" required defaultValue={p.briefTime || '20:00'} />
          </Field>
        </div>
        <div className="button-row"><Button type="submit" busy={busy}>{tr('savePreferences')}</Button></div>
      </form>
    </Card>
  );
}

/** Dashboard sign-in with Feishu: the login app (private scene) and which Feishu account counts as the owner. */
export function FeishuLoginCard() {
  const { run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config('private', 'feishu_login'), []);
  const [busy, wrap] = useBusy();
  const owner = config?.ownerName;
  return (
    <Card
      title={tr('account')}
      subtitle={tr('feishuHelp')}
      actions={config && (config.configured ? <Badge tone="ok" dot>{tr('appConfigured')}</Badge> : <Badge tone="warn" dot>{tr('notConfigured')}</Badge>)}
    >
      {error && <ErrorNote>{error}</ErrorNote>}
      {!config ? (!error && <Loading />) : (
        <>
          <form
            className="form"
            key={JSON.stringify(config)}
            onSubmit={e => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const body: Record<string, unknown> = { appId: String(f.get('appId')).trim() };
              const secret = String(f.get('appSecret') || '');
              if (secret) body.appSecret = secret;
              void wrap(async () => { if (await run(() => api.saveConfig('private', 'feishu_login', body), tr('appSaved'))) reload(); });
            }}
          >
            <div className="form-grid">
              <Field label={tr('appId')}><input name="appId" required defaultValue={config.appId || ''} /></Field>
              <SecretField name="appSecret" label={tr('appSecret')} saved={secretSaved(config, 'appSecret')} />
            </div>
            {config.callbackUrl && (
              <p className="muted small">{tr('redirectHelp')} <code>{config.callbackUrl}</code> {tr('appIdWarning')}</p>
            )}
            <div className="button-row"><Button type="submit" busy={busy}>{tr('save')}</Button></div>
          </form>
          {config.configured && (
            <div className="subsection">
              <h3>{tr('feishuAccount')} {owner ? <Badge tone="ok">{owner}</Badge> : <Badge tone="warn">{tr('unlinked')}</Badge>}</h3>
              <p className="muted small">{owner ? tr('onlyAccount') : tr('linkHelp')}</p>
              <div className="button-row">
                <Button small variant="secondary" onClick={() => { location.href = '/api/auth/feishu/start?purpose=bind'; }}>
                  {owner ? tr('relink') : tr('linkFeishu')}
                </Button>
                {owner && (
                  <Button
                    small
                    variant="danger"
                    onClick={async () => {
                      if (!window.confirm(tr('confirmUnlink', { owner }))) return;
                      if (await run(() => api.feishuUnbind(), tr('feishuUnlinked'))) reload();
                    }}
                  >
                    {tr('unlink')}
                  </Button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
