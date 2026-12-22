export type StarterInputKind = 'gutenberg-csv' | 'zlibrary-parquet' | 'zlib3-parquet'
export interface StarterInput {
  readonly id: string
  readonly name: string
  readonly collection: string
  readonly kind: StarterInputKind
  readonly url: string
  readonly sha256?: string
}

const GUTENBERG: StarterInput = Object.freeze({
  id: 'gutenberg', name: 'pg_catalog.csv.gz', collection: 'Project Gutenberg', kind: 'gutenberg-csv',
  url: 'https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv.gz'
})

function parquetInputs(kind: 'zlibrary-parquet' | 'zlib3-parquet', dataset: string, revision: string, pins: readonly (readonly [string, string])[]): StarterInput[] {
  return pins.map(([suffix, sha256], index) => {
    const ordinal = String(index).padStart(2, '0')
    const name = `train-000${ordinal}-of-${String(pins.length).padStart(5, '0')}-${suffix}.parquet`
    const zlib3 = kind === 'zlib3-parquet'
    return Object.freeze({ id: `${zlib3 ? 'zlib3' : 'zlibrary'}-${ordinal}`, name,
      collection: zlib3 ? 'Z-Library 3' : 'Z-Library', kind, sha256,
      url: `https://huggingface.co/datasets/P1ayer-1/${dataset}/resolve/${revision}/data/${name}` })
  })
}

// Swarmholler source.json: exact revision and per-file LFS SHA-256, not a moving branch.
export const STARTER_INPUTS: readonly StarterInput[] = Object.freeze([GUTENBERG, ...parquetInputs(
  'zlibrary-parquet', 'annas-archive-index', 'fee9c9df9b41f0a2f3730a6863f3ce3ffd24bc46', [
    ['0de08d15f83d5a95', 'b3005a74ca30e2ca6dc5a8ddc8a275db340f3877271672ae752555b9d8f08f15'],
    ['c5b87dfcfaaca263', '086083645d2dee61e9ca8e069de6f5dfa854a96b63417a60e72a0f5d8e339907'],
    ['b0dd6be7e63187a1', '4d8dc8fdd98d0b065eed786c2756873b652a8383a62fbb76805f113276ecc7a0'],
    ['0bbb9ba4be152d8b', 'f731700cb6681f16b5d7011d33b6cfe29352daf6ac15f38c54662db0f9586f37'],
    ['ea10c700bc0c6835', 'dc27ecd99d3245632291262d7957e579cff2a2929b8324891b3c5d2674b207d8'],
    ['fa58b4f7bc3ec283', 'e44756886570f26764a317b66345cb85166a872022d87ba1aafe89750dc1d350'],
    ['ed59a37788bfedc5', '47505e79575f144f45eefeae30e882fcd08e0d58841aadf397911072c6cf8971'],
    ['e36786f5069ebd1d', '7f811cfd2ae5a2d03ada29221430af4875b1602c38bae298bbde1d0885e85370'],
    ['91a3071dc8471e38', '2ae0a906abe3ec0538f70f7948556800ecb264160b9bfe338c592a3cd36a96e2'],
    ['0b5b1757686f33bd', '1ee01c5c8864d43a1393eca3adc49fc16639b1ccadf88366c0cec1d035d2ac40'],
    ['23cd38004aa9fe5e', '500159efccc2fe74ec365f244843c92d2eb9d81b68dc7dacab7c390e4363f2cf'],
    ['f0423707a2f379dd', 'b1046096da29e2aff76a45951bbc96bfeff2f1029aa425823e99e7f4a583927a'],
    ['3541a214f73c36cf', '60b3d2c0ee333db27437ab87d8c8b6cb1b9a5dcd378e0d30d2cf546fe6084667'],
    ['94ea5b888df94a3e', 'e851a1ef375b8a71fd39563cd733b3fc619a3ddaf5e9589abe7a9e4cc3e3e24f'],
    ['ff19e1d3c674dce3', '5242e4917d79406d4a57dacb93874b8931051fe114901f55aee61cc67ca02c7f'],
    ['dd633849fdd8070c', '048cdf4b90fcad0142968b56defe7ed43a26b27d2f828882173109da14912938'],
    ['cb1438e48baf670a', '90d4903cb35e4f9fd5ddb9542ed57d046c8c4e18df5e76af09c200862921fe83'],
    ['b2b51d65a0cfde19', '858089c6992df6962bfb05cef701558ba6fe4360dea77c0b63953ea7a7a79c5e']
  ])
])

// Optional, separate profile from zlib3_source.json; not the raw AA release.
export const ZLIB3_INPUTS: readonly StarterInput[] = Object.freeze(parquetInputs(
  'zlib3-parquet', 'annas-zlib3-index', '5ce4ab3cf5a57eb48b954f9e8c408ab8e4c764ba', [
    ['421d14d609b06e30', 'c06f449014008b8a340e2867d410cca603600bed7b0789faf086e4d5f91ec062'],
    ['33b56dc710868fcc', '0a10340de0523a670668108181b37c1bbd6fdfe3d6b72e0ca778b30f0cdb885a'],
    ['8801c913706c9de7', '03f8fb4e2130d081025c1b0678a43e16fd496f590f336481694ccfe3ccd16e1b'],
    ['11a7abbf65bdb652', '6eddb91d0a0133654434d69824e74344dabdba8de43cdc459744e1612a8e8735'],
    ['9f57636ca249d4d4', 'd4ee2a61f1d75b2ebd758638f6162089b4cabf8d258be21b92df22fd3345ef7e']
  ]))

const byId = new Map([...STARTER_INPUTS, ...ZLIB3_INPUTS].map((input) => [input.id, input]))
export function starterInput(id: string): StarterInput {
  const input = byId.get(id)
  if (!input) throw new Error('Unknown starter input.')
  return input
}

export function starterMaxBytes(input: StarterInput): number {
  return (input.sha256 ? 1024 : 64) * 1024 ** 2
}
