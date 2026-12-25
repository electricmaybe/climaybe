import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert';

// This repository is public: client, store and person names must not appear in it.
// Never write a name here in readable form. To block a new one, add the output of:
//   printf %s "name" | sha256sum
// Use lower case, letters only, no spaces ("Example Store" -> "examplestore").
const BLOCKED_NAME_HASHES = new Set([
  '02e17cffb9545ca48cac9ac403e5f60d304049accea32135e85a83aba3803ab6',
  '07334cd04a37163a3a72571120a7b0f43ae15755b6e4baa4416df62900c70dfd',
  '0b3bbfe7f17351c9340f7311e810fb69edacebb7043c88cd5914431505633c71',
  '199deb94d25d82c6d399b12a7b6c6b2e45ed06bce4449c12dac2d0c7ee36e6cd',
  '1a3166ddde952e7022bcb60a86f7774e7762fb549dda7f3755d90efec813c486',
  '1f3a110f81d473eaac89b8f4545e4e5818df6ba8f8b12ac3c78c4b83788c4e3f',
  '24e703689655b2ce1c814d51f55bf9cf64612fd05dd82caa4a968d22c66c1220',
  '335a204674fc6785c37a2d5558d99b9c533e65fb755d8cf4e103d90b06df8701',
  '33bfbffd9c7cb1a4370e778c5240aae88660af8740d497063bc8b69688676ab0',
  '409a3cb0a1ee1680c1341ce2d412ab756e5794b087ed185bc0fb2e9f621d6030',
  '45c38eeb859a8ffeaa5e202b03fd43cc73b986b62021ae3d6e7dc9cf6eb97d54',
  '4995baa63e0e2487000039c1a829fadc3e90a69b115a47b2280064292497bbc0',
  '5a8dc719a95f83d75c38479430c9eb241fbee45c8469ecebd2f7dac7464e0f58',
  '78c8e6226cf56dbb9e761241d061a3854843e33a0b25ce99cbe650908af695f2',
  '7fd5d226bb92a399ed60ae651234d3a30043f328f58beb18e7e5bc6fa6efeb55',
  '82187cabd30c6d8a19ba687e547b2b36e6e463fd233b1c78510215f89216c66b',
  '8a44532ee6640b9f023ce08b1d59f6552c8f928ec0a1324c1afa783a8bd9fc69',
  '98127b0fd30feea7ee42873ef8f59f5da368d5d2baffc6c8e2174670518c9f3d',
  '9a8db7c02fea4191fffaf9e41415214cf881f73e19222ab7a234360a404d01ea',
  '9b2e961cd20bff27e5d2152dc0247901257939b5b62775629db68f458e159f31',
  '9d5c65db580580e944194f66018d2f3609dfa14ab59e68c1e658bcf7a9774f4e',
  'ad4857459c157b6f3847f6c1a763659121bc27526ee2c2566d818452222b76a3',
  'b80abcf594f0a0ae6e894456f1df2ae749b469232959645ce99126a4403ea7f7',
  'b9f6da279ec59af95d121d1e1e502ecf056504e267f2f7dfc747ebd0f3f74298',
  'ba75e081ecd71963f37e2a65d848a0029e6bdbca0d713b508881dd15ae38826c',
  'c059862384bfa23ea71e2dd23e3c0d70d5d5428ec9f9336bc8705e305419fa80',
  'c05d7dee5709cade8fda30d1a87abb2de719ffcaa2d69b174ccc9c6d6aff11e0',
  'c2542850e5bf378a1a1ef39c3c873f375fb5623938c2a54a906fda4505705d94',
  'd40d18e9c8f73e6374659b4ec0857bdca79aa94d8d697ee81ca32e621aaa9b8b',
  'db7d60246a2ddfba7b43872261e24fbd905156a99a246fba320e59fb7dd066fe',
  'db9eb3baae67d2e591fd1d93d6fa05f1bb897639de1024d5b145af677efb74f8',
  'e8a22f6de2045e0f270f1cfbd4ad34ada07a450f5578d9add135b4f3eb4e5808',
  'eb5336bd4a70fdc9827d937c510ece5c48496d5adf54d409c1c3dca606815c1e',
  'f34965ca86ade9f9ad6bb080e451d5160bcb04545c34cf1859ab024a6c55259d',
  'f38e276553abb07d24cde3f5864ff16a20e61b107563107be73357e08663cef6',
  'f8e9a9379c9822e4cd24c6d1eb272c87a6614746c366ac614e3f306a28a12f99',
]);

// Neutral example stores. Any other *.myshopify.com address fails.
const NEUTRAL_STORES = new Set(
  `a b e f n x acme-north acme-south acme-staging bar baz demo dev example first foo main my-shop my_shop
  myshop north ok only other second shop south store store-a store-b store123 subdomain uk your-store`.split(/\s+/)
);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCANNED = [
  'README.md', 'WORKFLOW_UPDATES.md', 'CONTRIBUTING.md', 'package.json', 'commitlint.config.js',
  '.cursor', '.github', 'bin', 'docs', 'scripts', 'src', 'tests',
];

const sha256 = (word) => createHash('sha256').update(word).digest('hex');

/** Words and camelCase parts of a line, alone and joined with the next one or two ("Example Store", "exampleStore"). */
function candidates(line) {
  const words = line.match(/\p{L}+/gu) ?? [];
  const parts = words.flatMap((word) => word.match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+|\p{L}/gu) ?? []);
  const found = new Set();
  for (const list of [words, parts]) {
    list.forEach((_, i) => {
      for (const size of [1, 2, 3]) found.add(list.slice(i, i + size).join('').toLowerCase());
    });
  }
  return found;
}

const verdicts = new Map();
function isBlocked(word, hashes) {
  if (hashes !== BLOCKED_NAME_HASHES) return hashes.has(sha256(word));
  if (!verdicts.has(word)) verdicts.set(word, hashes.has(sha256(word)));
  return verdicts.get(word);
}

/** Problems as "label:line reason". The name itself is left out, because CI logs are public. */
function findProblems(text, label, hashes = BLOCKED_NAME_HASHES) {
  const problems = [];
  text.split('\n').forEach((line, i) => {
    if ([...candidates(line)].some((word) => isBlocked(word, hashes))) {
      problems.push(`${label}:${i + 1} contains a blocked name`);
    }
    for (const [, store] of line.matchAll(/([a-z0-9][a-z0-9_-]*)\.myshopify\.com/gi)) {
      if (!NEUTRAL_STORES.has(store.toLowerCase())) {
        problems.push(`${label}:${i + 1} uses a store address that is not a neutral example`);
      }
    }
  });
  return problems;
}

function listFiles(path) {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => listFiles(join(path, name)));
}

describe('public names', () => {
  it('has no client, store or person names in the CLI, docs, tests and repo config', () => {
    const problems = [];
    for (const file of SCANNED.flatMap((path) => listFiles(join(ROOT, path)))) {
      const label = relative(ROOT, file);
      const content = readFileSync(file);
      if (findProblems(label, 'path').length > 0) problems.push('a file path contains a blocked name');
      if (!content.includes(0)) problems.push(...findProblems(content.toString('utf-8'), label));
    }
    assert.deepStrictEqual(problems, []);
  });

  it('finds a blocked name in any spelling', () => {
    const hashes = new Set([sha256('samplebrand')]);
    for (const text of [
      'samplebrand', 'SAMPLEBRAND_NORTH', 'live-samplebrand', 'Sample Brand', 'sample-brand',
      'SampleBrandTheme', 'mySamplebrandStore', 'org/samplebrand#12',
    ]) {
      assert.deepStrictEqual(findProblems(text, 'f', hashes), ['f:1 contains a blocked name'], text);
    }
    assert.deepStrictEqual(findProblems('sample text, brand text', 'f', hashes), []);
  });

  it('allows only neutral example stores in myshopify.com addresses', () => {
    const address = (store) => [store, 'myshopify', 'com'].join('.');
    assert.deepStrictEqual(findProblems(address('acme-north'), 'f'), []);
    assert.strictEqual(findProblems(`ok\nhttps://${address('real-shop')}/admin`, 'f').length, 1);
  });
});
