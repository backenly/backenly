'use client'

/**
 * WHO CAN UPLOAD TO THIS BUCKET
 *
 * A bucket says who may upload into it (lib/storage/upload-access.ts): the
 * app's signed-in users, only those of them listed in a table the project
 * names (its admins, say), only its server, with a service-role key, or, on a
 * project whose migrations manage its security, whoever its own SQL policies
 * let in. This is where a person sees and changes it, beside the read rule
 * (BucketPolicyDialog). It applies from the next upload, and the change is one
 * entry in History, which can put it back.
 */

import { useId, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { KitButton, KitField, KitInput, KitModal, KitNote, KitRadio } from '@/components/inspector/kit'
import { RefusedLine } from '@/components/console/states'
import {
  UPLOAD_KINDS,
  isListName,
  listedRule,
  uploadKindOf,
  uploadListOf,
  type UploadKind,
  type UploadRule,
} from '@/lib/storage/upload-access'
import { UPLOAD_WORDS, uploadsOf } from './format'

export function BucketUploadsDialog({
  bucketName,
  current,
  ownPolicies,
  onClose,
  onSave,
}: {
  bucketName: string
  current: string | null | undefined
  /** True when this project's migrations manage its security, so its own policies can decide. */
  ownPolicies: boolean
  onClose: () => void
  onSave: (uploads: UploadRule) => Promise<void>
}) {
  const initial = uploadsOf(current)
  const initialList = uploadListOf(initial)
  const options = UPLOAD_KINDS.filter((option) => option !== 'policies' || ownPolicies || initial === 'policies')
  const [kind, setKind] = useState<UploadKind>(uploadKindOf(initial))
  const [table, setTable] = useState(initialList?.table ?? '')
  const [column, setColumn] = useState(initialList?.column ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const groupLabel = useId()

  const listTable = table.trim()
  const listColumn = column.trim()
  // The rule as it would be saved. A list needs both names before it is one.
  const named = isListName(listTable) && isListName(listColumn)
  const uploads: UploadRule | null =
    kind === 'listed' ? (named ? listedRule({ table: listTable, column: listColumn }) : null) : kind
  // Said only once something is typed that cannot be a table's or a column's name.
  const misnamed =
    kind === 'listed' && ((listTable !== '' && !isListName(listTable)) || (listColumn !== '' && !isListName(listColumn)))

  async function save() {
    if (!uploads) return
    setBusy(true)
    setError(null)
    try {
      await onSave(uploads)
    } catch (err) {
      // The server's own words: a refusal names what to change.
      setError(err instanceof Error ? err.message : 'Who can upload was not changed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <KitModal
      open
      title={
        <>
          Who can upload to <span className="font-mono text-[14px] font-medium">{bucketName}</span>
        </>
      }
      description="Applies from the next upload into this bucket."
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <KitButton variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </KitButton>
          <KitButton variant="primary" onClick={save} loading={busy} disabled={!uploads || uploads === initial}>
            Save
          </KitButton>
        </>
      }
    >
      <div className="space-y-[14px]">
        <p id={groupLabel} className="sr-only">
          Who can upload to {bucketName}
        </p>
        <div role="radiogroup" aria-labelledby={groupLabel} className="space-y-[12px]">
          {options.map((option) => (
            <KitRadio
              key={option}
              name="bucket-uploads"
              value={option}
              checked={kind === option}
              onChange={(v) => {
                setKind(v as UploadKind)
                setError(null)
              }}
              label={UPLOAD_WORDS[option].title}
              description={UPLOAD_WORDS[option].means}
              disabled={busy}
            />
          ))}
        </div>

        {/* The list: a table of this project, and its column holding the user's id. */}
        {kind === 'listed' && (
          <div className="grid gap-[12px] sm:grid-cols-2">
            <KitField label="Table" hint="One row for each user who may upload.">
              <KitInput
                value={table}
                onChange={(e) => {
                  setTable(e.target.value)
                  setError(null)
                }}
                placeholder="admins"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
              />
            </KitField>
            <KitField label="Column" hint="Holds the user’s id.">
              <KitInput
                value={column}
                onChange={(e) => {
                  setColumn(e.target.value)
                  setError(null)
                }}
                placeholder="user_id"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
              />
            </KitField>
          </div>
        )}
        {misnamed && (
          <RefusedLine>Use the table’s and the column’s own names: letters, digits and underscores, with no spaces.</RefusedLine>
        )}

        {/* What changes for the app, said before it does. */}
        {uploads && uploads !== initial && kind === 'signed_in' && (
          <KitNote icon={AlertTriangle} tone="warn">
            Anyone who signs up for your app can then add files to this bucket.
          </KitNote>
        )}
        {uploads && uploads !== initial && kind === 'listed' && (
          <KitNote icon={AlertTriangle} tone="warn">
            Only users with a row in {listTable} can then add files to this bucket. Uploads from everyone else are refused from
            then on, including ones already under way.
          </KitNote>
        )}
        {uploads && uploads !== initial && kind === 'server_only' && (
          <KitNote icon={AlertTriangle} tone="warn">
            Uploads from your app’s users are refused from then on, including ones already under way.
          </KitNote>
        )}
        {uploads && uploads !== initial && kind === 'policies' && (
          <KitNote icon={AlertTriangle} tone="warn">
            Until storage_objects has INSERT and DELETE policies for them, your app’s users can’t add or delete files here. Your
            server still can.
          </KitNote>
        )}
        {kind === 'policies' && !ownPolicies && (
          <KitNote icon={AlertTriangle} tone="warn">
            Backenly manages this project’s security now, so your policies aren’t asked and your app’s users can’t add or delete
            files here. Choose another rule to let them.
          </KitNote>
        )}

        {error && <RefusedLine>{error}</RefusedLine>}
      </div>
    </KitModal>
  )
}
