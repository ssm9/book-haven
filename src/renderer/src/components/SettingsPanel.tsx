import { useEffect, useId, useState, type FormEvent } from 'react'
import { Moon, Sun, Folder, SlidersHorizontal } from 'lucide-react'
import { PageHeading } from '@/components/PageElements'
import { applyTheme, readTheme, storeTheme } from '@/lib/theme'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  transferSettingLimits,
  unreadableSettingsMessage,
  type AppSettings,
  type SettingsDirectoryKind,
  type TransferSettings
} from '../../../shared/settings'

const directories = [
  {
    kind: 'database',
    key: 'databaseDirectory',
    label: 'Database Folder',
    hint: 'Where your searchable catalog index is stored. Restart Book Haven after changing this path; existing databases are not moved automatically.',
    action: 'Choose database folder'
  },
  {
    kind: 'downloads',
    key: 'downloadDirectory',
    label: 'Downloads Folder',
    hint: 'Where newly downloaded books are saved. Existing files stay in their previous folder.',
    action: 'Choose downloads folder'
  }
] as const

const transferFields = [
  { key: 'concurrency', label: 'Max Concurrent Downloads', hint: 'Download 1 to 4 books at a time.' },
  { key: 'downloadKiBps', label: 'Bandwidth Limit (KiB/s, 0 = Unlimited)', hint: 'Maximum download speed per transfer.' },
  { key: 'uploadKiBps', label: 'Upload Limit (KiB/s)', hint: 'Maximum upload speed per transfer. Use 0 for unlimited.' },
  { key: 'retryLimit', label: 'Automatic retries', hint: 'Retry failed downloads up to 5 times. Use 0 to turn retries off.' }
] as const

type Draft = Record<keyof TransferSettings, string>

function toDraft(settings: AppSettings): Draft {
  return {
    retryLimit: String(settings.retryLimit),
    concurrency: String(settings.concurrency),
    downloadKiBps: String(settings.downloadKiBps),
    uploadKiBps: String(settings.uploadKiBps)
  }
}

type Notice = { text: string; error?: boolean }

function saveError(error: unknown, fallback: string): string {
  // Electron prepends the IPC channel to errors thrown in the main process.
  return error instanceof Error && error.message.includes(unreadableSettingsMessage)
    ? unreadableSettingsMessage
    : fallback
}

export function SettingsPanel(): React.JSX.Element {
  const id = useId()
  const [theme, setTheme] = useState(readTheme)
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [reload, setReload] = useState(0)
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)

  useEffect(() => {
    let disposed = false
    async function load(): Promise<void> {
      try {
        const result = await window.settings.get()
        if (!disposed) {
          setSettings(result)
          setDraft(toDraft(result))
        }
      } catch {
        if (!disposed) setLoadFailed(true)
      }
    }
    void load()
    return () => {
      disposed = true
    }
  }, [reload])

  async function chooseDirectory(kind: SettingsDirectoryKind): Promise<void> {
    if (busy) return
    setBusy(true)
    setNotice(null)
    try {
      const result = await window.settings.chooseDirectory(kind)
      if (result) {
        setSettings(result)
        setNotice({
          text:
            kind === 'database'
              ? 'Database folder saved. Restart Book Haven to use it.'
              : 'New downloads will be saved to this folder.'
        })
      }
    } catch (error) {
      setNotice({
        text: saveError(
          error,
          'Could not change the directory. Check that it still exists and is accessible.'
        ),
        error: true
      })
    } finally {
      setBusy(false)
    }
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!draft || busy) return
    setBusy(true)
    setNotice(null)
    try {
      const result = await window.settings.update({
        retryLimit: Number(draft.retryLimit),
        concurrency: Number(draft.concurrency),
        downloadKiBps: Number(draft.downloadKiBps),
        uploadKiBps: Number(draft.uploadKiBps)
      })
      setSettings(result)
      setDraft(toDraft(result))
      setNotice({ text: 'Transfer settings saved.' })
    } catch (error) {
      setNotice({
        text: saveError(
          error,
          'Could not save transfer settings. Check that the app data directory is writable.'
        ),
        error: true
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="@container" aria-labelledby={`${id}-title`}>
      <PageHeading id={`${id}-title`} title="Settings" subtitle="Choose where Book Haven stores your index and downloaded books, and set transfer limits." />
      <fieldset className="panel mb-4 flex min-w-0 flex-wrap items-center justify-between gap-3 p-4 sm:p-5" aria-labelledby={`${id}-appearance`}>
        <div>
          <h3 id={`${id}-appearance`} className="text-base font-semibold">Appearance</h3>
          <p className="helper mt-0.5">Choose a light or dark theme.</p>
        </div>
        <div className="flex gap-1 rounded-lg border bg-background p-1">
          {([{ mode: 'dark', label: 'Dark', icon: Moon }, { mode: 'light', label: 'Light', icon: Sun }] as const).map(({ mode, label, icon: Icon }) => (
            <label key={mode} className="relative cursor-pointer">
              <input type="radio" name="theme" className="peer absolute inset-0 z-10 size-full cursor-pointer opacity-0" checked={theme === mode} onChange={() => { setTheme(mode); applyTheme(mode); storeTheme(mode) }} />
              <span className="flex h-8 items-center gap-1.5 rounded-md px-3 text-sm text-muted-foreground hover:bg-accent peer-checked:bg-gold-wash peer-checked:text-gold-ink peer-focus-visible:outline-2 peer-focus-visible:outline-offset-1 peer-focus-visible:outline-ring"><Icon size={15} aria-hidden="true" />{label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      {settings && draft && (
        <div className="space-y-4">
          <section className="panel" aria-labelledby={`${id}-directories`}>
            <h3 id={`${id}-directories`} className="flex items-center gap-2 border-b px-4 py-3 text-base font-semibold sm:px-5">
              <Folder size={17} aria-hidden="true" className="text-gold-ink" /> Storage Locations
            </h3>
            <div className="divide-y divide-border">
              {directories.map(({ kind, key, label, hint, action }) => (
                <div key={kind} className="flex flex-wrap items-center justify-between gap-3 p-4 sm:px-5">
                  <div className="min-w-0 flex-1 basis-64">
                    <h4 className="text-sm font-semibold">{label}</h4>
                    <p className="helper mt-1" id={`${id}-${kind}-hint`}>{hint}</p>
                    <p className="mt-2 w-fit max-w-full rounded-md bg-muted px-2 py-1 text-xs [overflow-wrap:anywhere]">{settings[key]}</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    aria-describedby={`${id}-${kind}-hint`}
                    onClick={() => void chooseDirectory(kind)}
                  >
                    {action}
                  </Button>
                </div>
              ))}
            </div>
          </section>

          <form onSubmit={(event) => void save(event)} className="panel">
            <h3 id={`${id}-transfers`} className="flex items-center gap-2 border-b px-4 py-3 text-base font-semibold sm:px-5"><SlidersHorizontal size={17} aria-hidden="true" className="text-gold-ink" /> Transfers</h3>
            <fieldset disabled={busy} className="min-w-0 p-4 sm:px-5" aria-labelledby={`${id}-transfers`}>
              <div className="grid gap-x-6 gap-y-4 @lg:grid-cols-2">
                {transferFields.map(({ key, label, hint }) => {
                  const fieldId = `${id}-${key}`
                  const { min, max } = transferSettingLimits[key]
                  return (
                    <div key={key} className="min-w-0">
                      <label className="mb-1 block text-sm font-semibold" htmlFor={fieldId}>
                        {label}
                      </label>
                      <Input
                        id={fieldId}
                        className="w-28 tabular-nums"
                        type="number"
                        required
                        min={min}
                        max={max}
                        step={1}
                        value={draft[key]}
                        onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                        aria-describedby={`${fieldId}-hint`}
                      />
                      <p id={`${fieldId}-hint`} className="mt-1 text-sm text-muted-foreground">
                        {hint}
                      </p>
                    </div>
                  )
                })}
              </div>
              <Button type="submit" disabled={busy} className="mt-4">
                Save transfer settings
              </Button>
            </fieldset>
          </form>
        </div>
      )}

      <p
        role="status"
        className={`mt-3 min-h-5 text-sm ${loadFailed || notice?.error ? 'text-destructive' : 'text-muted-foreground'}`}
      >
        {loadFailed ? 'Could not load settings.' : !settings ? 'Loading settings…' : notice?.text}
      </p>
      {loadFailed && (
        <Button
          type="button"
          variant="outline"
          className="mt-3"
          onClick={() => {
            setLoadFailed(false)
            setReload((count) => count + 1)
          }}
        >
          Try again
        </Button>
      )}
    </section>
  )
}
