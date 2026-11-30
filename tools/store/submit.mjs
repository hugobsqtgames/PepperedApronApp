// Sends a version to App Review, only when asked by hand (store-submit workflow):
//   ASC_KEY_JSON=… node tools/store/submit.mjs <version> <build> [--submit]
// Creates the App Store version if needed (Apple carries over the texts, screenshots and
// video of the previous one: they are not touched here), attaches the build, writes the
// "What's New" text from docs/store/whatsnew.json, copies the App Review contact from the
// last version if missing, then submits. Without --submit it only prepares and shows.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, findApp } from './asc.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [version, buildNumber] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const submit = process.argv.includes('--submit');
if (!version || !buildNumber) throw new Error('usage: submit.mjs <version> <build> [--submit]');
const notes = JSON.parse(fs.readFileSync(path.join(root, 'docs/store/whatsnew.json'), 'utf8'))[
  version
];
if (!notes?.fr || !notes?.en) throw new Error(`no "What's New" for ${version} in whatsnew.json`);
const LOCALE = { 'fr-FR': notes.fr, 'en-US': notes.en };

const app = await findApp();
const versions = (
  await api(
    'GET',
    `/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS&limit=20&fields[appStoreVersions]=versionString,appStoreState,releaseType,createdDate`,
  )
).data;
const previous = versions
  .filter((v) => v.attributes.versionString !== version)
  .sort((a, b) => b.attributes.createdDate.localeCompare(a.attributes.createdDate))[0];
let current = versions.find((v) => v.attributes.versionString === version);
if (!current) {
  current = (
    await api('POST', '/v1/appStoreVersions', {
      data: {
        type: 'appStoreVersions',
        attributes: {
          platform: 'IOS',
          versionString: version,
          // Released the way the previous version was.
          releaseType: previous?.attributes.releaseType ?? 'AFTER_APPROVAL',
        },
        relationships: { app: { data: { type: 'apps', id: app.id } } },
      },
    })
  ).data;
  console.info(`version ${version} created (release: ${current.attributes.releaseType})`);
} else
  console.info(
    `version ${version} exists · ${current.attributes.appStoreState} · release ${current.attributes.releaseType}`,
  );
const editable = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED'];
if (!editable.includes(current.attributes.appStoreState ?? 'PREPARE_FOR_SUBMISSION'))
  throw new Error(`version ${version} is ${current.attributes.appStoreState}: nothing to do`);

// The build, processed and valid.
const build = (
  await api(
    'GET',
    `/v1/builds?filter[app]=${app.id}&filter[version]=${buildNumber}&filter[preReleaseVersion.version]=${version}&limit=1`,
  )
).data[0];
if (!build) throw new Error(`build ${buildNumber} of ${version} not found`);
if (build.attributes.processingState !== 'VALID')
  throw new Error(`build ${buildNumber} is ${build.attributes.processingState}`);
await api('PATCH', `/v1/appStoreVersions/${current.id}/relationships/build`, {
  data: { type: 'builds', id: build.id },
});
console.info(`build ${buildNumber} attached`);

// "What's New" in each language.
const locs = (await api('GET', `/v1/appStoreVersions/${current.id}/appStoreVersionLocalizations`))
  .data;
for (const [locale, text] of Object.entries(LOCALE)) {
  const loc = locs.find((l) => l.attributes.locale === locale);
  if (!loc) throw new Error(`no ${locale} page on version ${version}`);
  await api('PATCH', `/v1/appStoreVersionLocalizations/${loc.id}`, {
    data: { type: 'appStoreVersionLocalizations', id: loc.id, attributes: { whatsNew: text } },
  });
  console.info(`${locale}: what's new written (${text.length} characters)`);
}

// App Review contact and notes: the last version's when this one has none.
const detail = await api('GET', `/v1/appStoreVersions/${current.id}/appStoreReviewDetail`).catch(
  () => null,
);
if (!detail?.data && previous) {
  const old = await api('GET', `/v1/appStoreVersions/${previous.id}/appStoreReviewDetail`).catch(
    () => null,
  );
  if (old?.data) {
    const a = old.data.attributes;
    const attributes = Object.fromEntries(
      [
        'contactFirstName',
        'contactLastName',
        'contactPhone',
        'contactEmail',
        'demoAccountRequired',
        'notes',
      ].map((k) => [k, a[k] ?? null]),
    );
    await api('POST', '/v1/appStoreReviewDetails', {
      data: {
        type: 'appStoreReviewDetails',
        attributes,
        relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: current.id } } },
      },
    });
    console.info('App Review contact copied from the last version');
  }
} else console.info('App Review contact present');

if (!submit) {
  console.info('ready, not submitted (run with submit to send it to App Review)');
  process.exit(0);
}

// The submission: one open per app, reused if it exists.
const open = (
  await api(
    'GET',
    `/v1/reviewSubmissions?filter[app]=${app.id}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW&limit=1`,
  )
).data[0];
const submission =
  open ??
  (
    await api('POST', '/v1/reviewSubmissions', {
      data: {
        type: 'reviewSubmissions',
        attributes: { platform: 'IOS' },
        relationships: { app: { data: { type: 'apps', id: app.id } } },
      },
    })
  ).data;
const items = (await api('GET', `/v1/reviewSubmissions/${submission.id}/items`)).data;
if (!items.length)
  await api('POST', '/v1/reviewSubmissionItems', {
    data: {
      type: 'reviewSubmissionItems',
      relationships: {
        reviewSubmission: { data: { type: 'reviewSubmissions', id: submission.id } },
        appStoreVersion: { data: { type: 'appStoreVersions', id: current.id } },
      },
    },
  });
const done = await api('PATCH', `/v1/reviewSubmissions/${submission.id}`, {
  data: { type: 'reviewSubmissions', id: submission.id, attributes: { submitted: true } },
});
console.info(`submitted to App Review · ${done.data.attributes.state}`);
