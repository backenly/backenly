'use client'

/**
 * WHICH FILES THIS BUCKET TAKES
 *
 * A bucket's file rules (lib/storage/file-rules.ts): the MIME types it takes,
 * `image/*` for every image and none for any type, and its largest file. A
 * bucket made without saying takes files up to 10 MB of jpg, png, gif, webp,
 * pdf, txt and csv. This is where a person sees and changes them, beside who
 * may read and who may upload. They apply from the next upload, and the
 * change is one entry in History, which can put it back.
 */

import { useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { KitButton, KitField, KitInput, KitModal, KitNote } from '@/components/inspector/kit'
import { RefusedLine } from '@/components/console/states'
import type { StorageBucket } from '@/lib/api/storage'

/** The largest file a rule may allow, in MB: the largest single upload of any kind (lib/storage/file-rules.ts). */
const MAX_MB = 2048
/** A MIME type or a `type/*` family, as the server checks it (lib/storage/file-rules.ts). */
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/([a-z0-9][a-z0-9!#$&^_.+-]{0,126}|\*)$/

export interface FileRulesChange {
  allowedTypes?: string[]
  maxFileSizeMb?: number
}

/** The types as typed: separated by commas or spaces, lower-case, each once. */
function typesOf(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((t) => t.trim().toLowerCase()).filter(Boolean))]
}

export function BucketFileRulesDialog({
  bucketName,
  rules,
  onClose,
  onSave,
}: {
  bucketName: string
  rules: StorageBucket['rules']
  onClose: () => void
  onSave: (change: FileRulesChange) => Promise<void>
}) {
  const initialTypes = (rules?.allowedTypes ?? []).join(', ')
  const initialMb = rules ? String(rules.maxFileSizeMb) : '10'
  const [typesText, setTypesText] = useState(initialTypes)
  const [mbText, setMbText] = useState(initialMb)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const types = typesOf(typesText)
  const wrongTypes = types.filter((t) => t !== '*/*' && !MEDIA_TYPE.test(t))
  const mb = Number(mbText)
  const mbWrong = mbText.trim() === '' || !Number.isFinite(mb) || mb <= 0 || mb > MAX_MB
  const typesChanged = types.join(',') !== typesOf(initialTypes).join(',')
  const mbChanged = !mbWrong && mb !== Number(initialMb)
  const extensions = rules?.allowedExtensions ?? []
  const valid = wrongTypes.length === 0 && !mbWrong

  async function save() {
    if (!valid || (!typesChanged && !mbChanged)) return
    setBusy(true)
    setError(null)
    try {
      // Only what changed: saving the types also replaces the bucket's
      // extension list, which a change of size alone must not do.
      await onSave({ ...(typesChanged ? { allowedTypes: types } : {}), ...(mbChanged ? { maxFileSizeMb: mb } : {}) })
    } catch (err) {
      // The server's own words: a refusal names what to change.
      setError(err instanceof Error ? err.message : 'The file rules were not changed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <KitModal
      open
      title={
        <>
          Files <span className="font-mono text-[14px] font-medium">{bucketName}</span> takes
        </>
      }
      description="Applies from the next upload into this bucket. Executable files are refused whatever these say."
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <KitButton variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </KitButton>
          <KitButton variant="primary" onClick={save} loading={busy} disabled={!valid || (!typesChanged && !mbChanged)}>
            Save
          </KitButton>
        </>
      }
    >
      <div className="space-y-[14px]">
        <KitField label="Types" hint="MIME types, separated by commas: image/png, application/pdf. image/* takes every image. Empty takes any type.">
          <KitInput
            value={typesText}
            onChange={(e) => {
              setTypesText(e.target.value)
              setError(null)
            }}
            placeholder="Any type"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
          />
        </KitField>
        {wrongTypes.length > 0 && (
          <RefusedLine>
            Not a MIME type: {wrongTypes.join(', ')}. Write each as type/subtype (image/png) or type/* (image/*).
          </RefusedLine>
        )}

        <KitField label="Largest file, in MB" hint={`Up to ${MAX_MB.toLocaleString('en-US')} MB. An upload through the upload route carries at most 100 MB; larger files go by multipart or signed upload.`}>
          <KitInput
            value={mbText}
            onChange={(e) => {
              setMbText(e.target.value)
              setError(null)
            }}
            inputMode="decimal"
            autoComplete="off"
            disabled={busy}
          />
        </KitField>
        {mbWrong && <RefusedLine>Give a number of megabytes above 0 and at most {MAX_MB.toLocaleString('en-US')}.</RefusedLine>}

        {/* What changes for the app, said before it does. */}
        {typesChanged && extensions.length > 0 && (
          <KitNote icon={AlertTriangle} tone="warn">
            This bucket also takes only files named {extensions.join(' ')}. Saving the types removes that list, and the types decide.
          </KitNote>
        )}
        {typesChanged && types.length === 0 && (
          <KitNote icon={AlertTriangle} tone="warn">
            The bucket then takes files of any type.
          </KitNote>
        )}

        {error && <RefusedLine>{error}</RefusedLine>}
      </div>
    </KitModal>
  )
}
