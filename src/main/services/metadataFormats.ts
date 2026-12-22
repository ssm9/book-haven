export type MetadataFileKind = 'aa' | 'libgen-fiction' | 'libgen-nonfiction' | 'zlib3-map'
export type MetadataRole = 'records' | 'file-map'

export interface MetadataFileClassification {
  kind: MetadataFileKind
  collection: string
  mode: 'native' | 'source-table'
  role: MetadataRole
}

/** Identify every map part, including unsupported fragments, before selecting a single map. */
export function isZlib3MapPart(name: string): boolean {
  return /^allthethings\.annas_archive_meta__aacid__zlib3_files\.[0-9]{5}\.dat\.gz$/.test(name) && !/[^a-zA-Z0-9_.-]/.test(name)
}

/** A basename allowlist for the existing parsers, not proof of the payload schema. */
export function classifyMetadataFile(name: string): MetadataFileClassification | undefined {
  // Reject paths, whitespace and other lookalikes; don't normalize untrusted names.
  if (/[^a-zA-Z0-9_.-]/.test(name)) return undefined
  if (/^aarecords__(?:0|[1-9][0-9]{0,3})\.jsonl?(?:\.gz)?$/.test(name)) {
    return { kind: 'aa', collection: 'Anna’s Archive books', mode: 'native', role: 'records' }
  }
  const libgen = /^allthethings\.libgenrs_(fiction|updated)\.[0-9]{5}\.dat\.gz$/.exec(name)
  if (libgen) {
    const fiction = libgen[1] === 'fiction'
    return { kind: fiction ? 'libgen-fiction' : 'libgen-nonfiction', collection: fiction ? 'LibGen.rs fiction' : 'LibGen.rs nonfiction', mode: 'source-table', role: 'records' }
  }
  // The existing map importer replaces the complete link table. It does not merge
  // fragments; only the documented single-export basename is supported.
  if (name === 'allthethings.annas_archive_meta__aacid__zlib3_files.00000.dat.gz') {
    return { kind: 'zlib3-map', collection: 'Z-Library 3 file links', mode: 'source-table', role: 'file-map' }
  }
  return undefined
}
