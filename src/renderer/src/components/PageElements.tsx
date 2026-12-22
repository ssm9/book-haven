import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'

export function PageHeading({ id, title, subtitle }: { id: string; title: string; subtitle?: string }): React.JSX.Element {
  return (
    <header className="mb-5 border-b pb-4">
      <h2 id={id} tabIndex={-1} className="font-serif text-[2.3rem] leading-tight tracking-tight sm:text-[2.7rem]">{title}</h2>
      {subtitle && <p className="mt-2 max-w-[70ch] text-sm leading-relaxed text-muted-foreground sm:text-[0.9375rem]">{subtitle}</p>}
    </header>
  )
}

export function EmptyState({ icon: Icon, title, description, children }: { icon: LucideIcon; title: string; description: string; children?: ReactNode }): React.JSX.Element {
  return (
    <div className="panel grid justify-items-center px-5 py-7 text-center sm:px-8 sm:py-9">
      <div className="empty-illustration" aria-hidden="true"><Icon size={34} strokeWidth={1.45} className="text-gold-ink" /></div>
      <h3 className="mt-3 font-serif text-2xl text-foreground sm:text-[1.8rem]">{title}</h3>
      <p className="helper mt-2 max-w-[44ch]">{description}</p>
      {children && <div className="mt-5">{children}</div>}
    </div>
  )
}

export function ToolRow({ title, description, children }: { title: string; description: string; children: ReactNode }): React.JSX.Element {
  return (
    <section className="space-y-2 py-3">
      <div>
        <h4 className="text-sm font-semibold">{title}</h4>
        <p className="helper mt-0.5">{description}</p>
      </div>
      {children}
    </section>
  )
}
