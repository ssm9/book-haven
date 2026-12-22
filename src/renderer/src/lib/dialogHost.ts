import { useSyncExternalStore } from 'react'

export interface ConfirmRequest {
  kind: 'confirm'
  message: string
  detail: string
  actionLabel: string
  resolve: (value: boolean) => void
}

export interface PickRequest {
  kind: 'pick'
  pickKind: 'file' | 'directory'
  title: string
  resolve: (value: string | null) => void
}

export type DialogRequest = ConfirmRequest | PickRequest

let request: DialogRequest | null = null
const listeners = new Set<() => void>()

function publish(next: DialogRequest | null): void {
  request = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useDialogRequest(): DialogRequest | null {
  return useSyncExternalStore(subscribe, () => request)
}

export function confirmAction(message: string, detail: string, actionLabel: string): Promise<boolean> {
  if (request) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => publish({ kind: 'confirm', message, detail, actionLabel, resolve }))
}

export function pickPath(kind: 'file' | 'directory', title: string): Promise<string | null> {
  if (request) return Promise.resolve(null)
  return new Promise<string | null>((resolve) => publish({ kind: 'pick', pickKind: kind, title, resolve }))
}

export function resolveConfirm(value: boolean): void {
  if (!request || request.kind !== 'confirm') return
  const { resolve } = request
  publish(null)
  resolve(value)
}

export function resolvePick(value: string | null): void {
  if (!request || request.kind !== 'pick') return
  const { resolve } = request
  publish(null)
  resolve(value)
}
