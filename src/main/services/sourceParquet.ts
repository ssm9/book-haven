import type { SourceInputFile } from './sourceInputFile'

const SQL = {
  starter: `SELECT left(trim(coalesce(title, '')), 10000), left(trim(coalesce(author, '')), 10000),
    left(cast(year AS VARCHAR), 10000), left(cast(language AS VARCHAR), 10000),
    left(cast(extension AS VARCHAR), 10000), left(cast(md5 AS VARCHAR), 33),
    left(cast(zlibrary_id AS VARCHAR), 19), PILIMI_COLUMN FROM read_parquet(?)`,
  zlib3: `SELECT left(cast(aacid AS VARCHAR), 256), left(cast(metadata.zlibrary_id AS VARCHAR), 19),
    left(trim(coalesce(metadata.title, '')), 10000), left(trim(coalesce(metadata.author, '')), 10000),
    left(cast(metadata.year AS VARCHAR), 10000), left(cast(metadata.language AS VARCHAR), 10000),
    left(cast(metadata.extension AS VARCHAR), 10000), left(cast(metadata.md5_reported AS VARCHAR), 33),
    left(cast(to_json(list_slice(metadata.isbns, 1, 128)) AS VARCHAR), 10000)
    FROM read_parquet(?)`
} as const

/** Only statically projected columns leave DuckDB, in bounded streaming vectors. */
export async function* readSourceParquet(file: SourceInputFile, projection: keyof typeof SQL, signal: AbortSignal): AsyncGenerator<unknown[]> {
  signal.throwIfAborted()
  // Local path only; DuckDB treats these characters as a glob even in a bound parameter.
  if (!file.path.toLowerCase().endsWith('.parquet') || /[*?\[\]]/.test(file.path) || /^(?:\\\\|\/\/)/.test(file.path)) {
    throw new Error('Select a local .parquet file with no wildcard characters in its path.')
  }
  const { DuckDBInstance } = await import('@duckdb/node-api')
  await file.check()
  const instance = await DuckDBInstance.create(':memory:', {
    threads: '2', memory_limit: '512MB', max_temp_directory_size: '0B',
    autoinstall_known_extensions: 'false', autoload_known_extensions: 'false'
  })
  try {
    signal.throwIfAborted()
    const connection = await instance.connect()
    const interrupt = (): void => connection.interrupt()
    signal.addEventListener('abort', interrupt, { once: true })
    try {
      signal.throwIfAborted()
      await connection.run('SET allowed_paths = [$1]', [file.path])
      await connection.run('SET enable_external_access = false')
      await connection.run('SET lock_configuration = true')
      await file.check()
      let sql: string = SQL[projection]
      if (projection === 'starter') {
        const schema = await connection.run('DESCRIBE SELECT * FROM read_parquet(?)', [file.path])
        const columns = await schema.getColumns()
        sql = sql.replace('PILIMI_COLUMN', columns[0].includes('pilimi_torrent') ? 'left(cast(pilimi_torrent AS VARCHAR), 1025)' : 'NULL')
      }
      const result = await connection.stream(sql, [file.path])
      if (!result.isStreaming) throw new Error('The Parquet reader did not provide a streaming result.')
      for await (const chunk of result) {
        signal.throwIfAborted()
        for (let i = 0; i < chunk.rowCount; i++) {
          signal.throwIfAborted()
          yield chunk.getRowValues(i)
        }
      }
      signal.throwIfAborted()
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      signal.removeEventListener('abort', interrupt)
      connection.closeSync()
    }
  } finally { instance.closeSync() }
}
