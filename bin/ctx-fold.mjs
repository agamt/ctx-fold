#!/usr/bin/env node
// ctx-fold v0.9.0 CLI — shared second brain for basic & frontier AI models.
// Daily surface: setup, load, save, status. Full v0.8 primitives remain intact (--help-all).
import fs from 'node:fs';
import { compactLimit } from '../src/formatters/compact.mjs';
import {
  CtxFoldError,
  ERROR_CODES,
  initWorkspace,
  opChanges,
  opFind,
  opFold,
  opLoad,
  opPurge,
  opRead,
  opRecord,
  opRestore,
  opReview,
  opSave,
  opSetup,
  opStatus,
  opUnfold,
  previewRecord,
} from '../src/index.mjs';

const VERSION = '0.9.0';

function printDailyHelp() {
  const help = `ctx-fold v${VERSION} · Otak kedua universal lintas model & klien AI

Perintah harian (cukup 4 perintah):
  setup      Siapkan ruang memori proyek / brankas pusat (--vault, --link, --local)
  load       Baca posisi aktif + indeks topik (--format brief|compact|bundle|json, --copy)
             Eksperimen: --format compact --c-fixed [--id slug#ID]
  save       Validasi Mini-ADR & pratinjau diff (default dry-run). Tambah -y untuk simpan, --paste dari clipboard
  status     Lihat proyek aktif, revisi AKTIF.md, dan daftar proyek terdaftar

Contoh cepat:
  ctx-fold setup --vault "D:\\ctx-brain"      # Sekali saja: atur folder brankas pusat
  ctx-fold setup                              # Di folder proyek: buat & tautkan otomatis
  ctx-fold load --copy                        # Salin bundel konteks ke clipboard (Web AI)
  ctx-fold save --paste                       # Pratinjau diff blok Mini-ADR dari clipboard
  ctx-fold save --paste -y                    # Simpan permanen setelah cek diff

Opsi ringkas:
  -p, --project <nama>        Pilih proyek terdaftar dari folder mana saja
  -f, --file <adr.md>         Baca blok Mini-ADR dari berkas (untuk save)
  -y, --commit                Simpan permanen (tanpa flag ini, save selalu dry-run)
  --confirm-plan <planHash>   Ikat commit ke sidik jari rencana dari pratinjau dry-run
  --help-all                  Tampilkan 10 perintah lanjutan (read/find/fold/unfold/changes/record/review/...)
  --version, -v               Tampilkan versi
`;
  process.stdout.write(help);
}

function printFullHelp() {
  const help = `ctx-fold v${VERSION} · Daftar lengkap perintah (harian + primitif v0.8)

Perintah harian (mode AI basic & pengguna):
  setup      Inisialisasi brankas (--vault), tautkan memori lama (--link), atau mode proyek (--local)
  load       Muat Tier 0 read-only (AKTIF.md + indeks topik + struk konfirmasi)
  save       Simpan blok Mini-ADR datar 2 tahap (default dry-run, -y untuk commit, --paste / --stdin / --file)
  status     Ringkasan status proyek aktif dan registry global

Operasi primitif (audit mendalam & AI top — tetap 100% utuh):
  init       Inisialisasi ruang kerja (.ctx-fold/config.json)
  purge      Hapus salinan arsip & peta turunan tanpa mengubah sumber asli
  read       Baca langsung sumber/rentang/judul dengan verifikasi versi & batas byte UTF-8
  find       Cari frasa literal atau ID di dalam ruang dengan konteks & laporan cakupan
  fold       Buat peta struktur/judul/baris (dan salinan arsip jika diizinkan & --archive)
  unfold     Buka cuplikan versi tertentu antarproses dari arsip atau sumber yang cocok
  restore    Pulihkan versi tersimpan ke jalur baru dengan verifikasi SHA-256 pra/pasca-tulis
  changes    Bandingkan ruang kini terhadap acuan tinjauan secara read-only
  record     Simpan catatan topik (+ papan aktif) dengan cek revisi, idempotensi, pemulihan, atau --dry-run
  review     Simpan tinjauan tugas (--mode task), periksa pakai ulang (--check-reuse), lihat catatan (--inspect), atau perbarui acuan bersama (--mode shared)

Opsi umum:
  --dir <folder>       Direktori ruang kerja (bawaan: direktori kerja saat ini)
  --space <id>         Identitas ruang (wajib untuk operasi primitif)
  --max-bytes <n>      Batas byte keluaran
  --input <file.json>  Baca opsi terstruktur dari berkas JSON
  --compact            Keluarkan JSON satu baris ringkas (mengurangi byte stdout)
  --log-metrics        Catat metrik non-sensitif ke .ctx-fold/metrics.jsonl (bawaan: nonaktif)
  --no-log             Nonaktifkan pencatatan metrik secara eksplisit
  --help, -h           Tampilkan bantuan ringkas harian
  --help-all           Tampilkan bantuan lengkap ini
  --version, -v        Tampilkan versi
`;
  process.stdout.write(help);
}

const BOOLEAN_FLAGS = new Set([
  'archive',
  'allow-archive',
  'allow-write',
  'read-only',
  'ignore-case',
  'raw',
  'correction',
  'recover',
  'reconcile-active',
  'handled-all-changes',
  'force',
  'log-metrics',
  'no-log',
  'no-map',
  'compact',
  'c-fixed',
  'help',
  'help-all',
  'dry-run',
  'commit',
  'yes',
  'copy',
  'paste',
  'stdin',
  'local',
  'check-duplicate-claim',
  'allow-batas',
]);

const VALUE_REQUIRED_FLAGS = new Set([
  'dir',
  'space',
  'project',
  'vault',
  'link',
  'name',
  'file',
  'format',
  'input',
  'confirm-plan',
  'max-bytes',
  'max-statement-chars',
  'max-active-update-chars',
  'path',
  'expected-version',
  'expected-revision',
  'from',
  'to',
  'lines',
  'heading',
  'byte-offset',
  'query',
  'scope',
  'context',
  'max-matches',
  'cursor',
  'version',
  'baseline',
  'id',
  'topic',
  'expected-topic-revision',
  'expected-topic-version',
  'active',
  'expected-active-revision',
  'expected-active-version',
  'kind',
  'date',
  'author',
  'statement',
  'reason',
  'source',
  'relation',
  'active-section',
  'active-update',
  'correction-id',
  'mode',
  'task',
  'verdict',
  'authority',
  'evidence',
  'batas',
  'close-batas',
  'actor',
  'action',
  'target',
  'eval-time',
  'evaluator-version',
  'expected-baseline',
  'expected-inventory',
  'expected-state',
  'note',
  'check-reuse',
  'inspect',
  'allowed-roots',
  'allowed-extensions',
  'denied-paths',
  'active-board',
  'retention-note',
]);

const NON_EMPTY_VALUE_FLAGS = new Set([
  'dir',
  'space',
  'project',
  'vault',
  'link',
  'name',
  'file',
  'format',
  'input',
  'confirm-plan',
]);

const SHORT_FLAGS = new Set(['-h', '-v', '-y', '-p', '-f']);

function parseStrictBool(raw, flagName) {
  if (raw === true || raw === false) return raw;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new CtxFoldError(
    ERROR_CODES.ARGUMEN_TIDAK_SAH,
    `Nilai boolean tidak sah untuk "--${flagName}": "${raw}". Gunakan hanya true atau false.`,
    {
      flag: flagName,
      value: raw,
      fixHint: `Gunakan "--${flagName}=true" atau "--${flagName}=false" (jangan pakai 0/1/no/yes).`,
    }
  );
}

function parseArgs(argv) {
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token === '-v') {
      flags.version = true;
      continue;
    }
    if (token === '-y') {
      flags.yes = true;
      continue;
    }
    if (token === '-p' || token === '-f') {
      const targetKey = token === '-p' ? 'project' : 'file';
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-') || argv[i + 1].trim() === '') {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          `Flag "${token}" (--${targetKey}) wajib diikuti nilai argumen.`,
          {
            flag: targetKey,
            fixHint: token === '-p' ? 'Contoh: ctx-fold load -p nama-proyek' : 'Contoh: ctx-fold save -f kandidat-adr.md',
          }
        );
      }
      flags[targetKey] = argv[++i];
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      let key;
      let val;
      if (eqIdx !== -1) {
        key = token.slice(2, eqIdx);
        val = token.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          val = parseStrictBool(val, key);
        } else if (NON_EMPTY_VALUE_FLAGS.has(key) && val.trim() === '') {
          throw new CtxFoldError(
            ERROR_CODES.ARGUMEN_TIDAK_SAH,
            `Flag "--${key}" tidak boleh bernilai kosong.`,
            { flag: key, fixHint: `Berikan nilai yang sah untuk "--${key}".` }
          );
        }
      } else {
        key = token.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          if (i + 1 < argv.length && (argv[i + 1] === 'true' || argv[i + 1] === 'false')) {
            val = argv[++i] === 'true';
          } else {
            val = true;
          }
        } else if (VALUE_REQUIRED_FLAGS.has(key)) {
          if (
            i + 1 >= argv.length ||
            argv[i + 1].startsWith('--') ||
            SHORT_FLAGS.has(argv[i + 1]) ||
            (NON_EMPTY_VALUE_FLAGS.has(key) && argv[i + 1].trim() === '')
          ) {
            throw new CtxFoldError(
              ERROR_CODES.ARGUMEN_TIDAK_SAH,
              `Flag "--${key}" wajib diikuti nilai argumen.`,
              { flag: key, fixHint: `Contoh: --${key} <nilai>` }
            );
          }
          val = argv[++i];
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          val = argv[++i];
        } else {
          val = true;
        }
      }
      if (key in flags) {
        if (Array.isArray(flags[key])) flags[key].push(val);
        else flags[key] = [flags[key], val];
      } else {
        flags[key] = val;
      }
    } else {
      positionals.push(token);
    }
  }

  return { flags, positionals };
}

function assertOptionalBool(val, name) {
  if (val === undefined) return undefined;
  if (typeof val !== 'boolean') {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Nilai "${name}" harus berupa boolean (true/false), diterima: ${JSON.stringify(val)}.`,
      { field: name }
    );
  }
  return val;
}

function validateConfirmPlanHash(val, sourceLabel) {
  if (typeof val !== 'string' || !/^[0-9a-f]{64}$/i.test(val)) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Nilai confirmPlan (${sourceLabel}) tidak sah: harus berupa string 64 karakter heksadesimal SHA-256 (diterima: ${JSON.stringify(val)}).`,
      {
        field: 'confirmPlan',
        fixHint: 'Gunakan nilai PlanHash 64 karakter hex persis dari keluaran "ctx-fold save" (dry-run), atau hapus opsi confirmPlan.',
      }
    );
  }
  return val.toLowerCase();
}

function resolveNonConflictingFlag(cliVal, jsonVal, name) {
  if (cliVal !== undefined && jsonVal !== undefined && cliVal !== jsonVal) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Konflik opsi "${name}": CLI (${JSON.stringify(cliVal)}) berbeda dengan berkas --input JSON (${JSON.stringify(jsonVal)}).`,
      { field: name }
    );
  }
  return cliVal !== undefined ? cliVal : jsonVal;
}

function parseList(val) {
  if (val === undefined || val === null) return undefined;
  const arr = Array.isArray(val) ? val : [val];
  return arr
    .flatMap((v) => String(v).split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseLinesFlag(flags) {
  let from = flags.from !== undefined ? Number(flags.from) : null;
  let to = flags.to !== undefined ? Number(flags.to) : null;
  if (flags.lines !== undefined) {
    const str = String(flags.lines).trim();
    const parts = str.split(/[-:]/);
    if (parts.length === 1) {
      from = Number(parts[0]);
      to = Number(parts[0]);
    } else if (parts.length === 2) {
      from = Number(parts[0]);
      to = Number(parts[1]);
    } else {
      throw new CtxFoldError(
        ERROR_CODES.RENTANG_TIDAK_SAH,
        `Format --lines tidak sah: "${str}" (gunakan contoh: --lines 60-62).`
      );
    }
  }
  return { from, to };
}

function loadInputJson(inputPath) {
  if (!inputPath) return {};
  try {
    return JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  } catch (err) {
    throw new CtxFoldError(
      ERROR_CODES.ARGUMEN_TIDAK_SAH,
      `Gagal membaca berkas masukan JSON "${inputPath}": ${err.message}`
    );
  }
}

function readAllStdin() {
  return fs.readFileSync(0, 'utf8');
}

let outputPretty = true;
let activeDailyCommand = null;
let activeFormat = null;

function formatOutput(obj) {
  return outputPretty ? JSON.stringify(obj, null, 2) + '\n' : JSON.stringify(obj) + '\n';
}

function formatDailyError(errPayload) {
  const lines = [`GAGAL [${errPayload.code || errPayload.status}]: ${errPayload.message}`];
  if (Array.isArray(errPayload.batchReport) && errPayload.batchReport.length > 0) {
    lines.push('Status per entri:');
    for (const r of errPayload.batchReport) {
      lines.push(`  - [${r.entryId}] (${r.topicPath}): ${r.outcome}${r.errorCode ? ` [${r.errorCode}]` : ''}`);
    }
  }
  if (errPayload.fixHint) {
    lines.push(`Perbaikan: ${errPayload.fixHint}`);
  }
  return lines.join('\n') + '\n';
}

function formatSetupText(res) {
  if (res.status === 'BRANKAS_DISIMPAN') {
    return [
      `[ctx-fold: brankas pusat disimpan]`,
      `Lokasi   : ${res.defaultVault}`,
      `Registry : ${res.registryPath}`,
      `Lanjut   : ${res.nextStep}`,
      '',
    ].join('\n');
  }
  return [
    `[ctx-fold: proyek siap | mode=${res.mode}]`,
    `Proyek   : ${res.projectName} (ruang=${res.space})`,
    `Memori   : ${res.memoryDir}`,
    `Config   : ${res.initializedConfig ? 'baru dibuat' : 'sudah ada (dipertahankan)'}`,
    `Scaffold : ${res.createdFiles.length > 0 ? res.createdFiles.join(', ') : 'sudah lengkap (tidak ada ditimpa)'}`,
    `Lanjut   : jalankan "ctx-fold load" untuk mulai, atau "ctx-fold status" untuk cek semua proyek.`,
    '',
  ].join('\n');
}

function run() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    printDailyHelp();
    return;
  }
  if (argv[0] === '--help-all') {
    printFullHelp();
    return;
  }
  if (argv[0] === '--version' || argv[0] === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const command = argv[0];
  const DAILY_COMMANDS = new Set(['setup', 'load', 'save', 'status']);
  if (DAILY_COMMANDS.has(command)) {
    activeDailyCommand = command;
  }
  // Preserve compact's empty stdout contract even when argument parsing fails.
  if (command === 'load' && argv.some((arg,i) =>
    arg === '--format=compact' || (arg === '--format' && argv[i+1] === 'compact'))) activeFormat = 'compact';

  let parsed;
  try {
    parsed = parseArgs(argv.slice(1));
  } catch (err) {
    // A missing flag value can fail before normal JSON option resolution.
    if (command === 'load' && activeFormat !== 'compact') {
      const options = argv.slice(1, argv.includes('--') ? argv.indexOf('--') : argv.length);
      const i = options.findIndex(arg => arg === '--input' || arg.startsWith('--input='));
      if (i >= 0) {
        const file = options[i] === '--input' ? options[i+1] : options[i].slice(8);
        try {
          if (file && !file.startsWith('--') && loadInputJson(file)?.format === 'compact') activeFormat = 'compact';
        } catch { /* Preserve the original argument error. */ }
      }
    }
    throw err;
  }
  const { flags, positionals } = parsed;

  if (flags['help-all']) {
    printFullHelp();
    return;
  }
  if (flags.help) {
    printDailyHelp();
    return;
  }

  outputPretty = !flags.compact;
  if (command === 'load' && Array.isArray(flags.format)) {
    process.stderr.write(formatDailyError({
      code: ERROR_CODES.ARGUMEN_TIDAK_SAH, message: 'Flag --format tidak boleh diberikan lebih dari sekali.',
    }));
    process.exitCode = 1;
    return;
  }
  activeFormat = flags.format || null;

  const fileInput = loadInputJson(flags.input);
  if (command === 'load' && fileInput?.format === 'compact') activeFormat = 'compact';
  const dir = resolveNonConflictingFlag(flags.dir, fileInput.dir, 'dir') || null;
  const space = resolveNonConflictingFlag(flags.space, fileInput.space, 'space') || null;
  const project = resolveNonConflictingFlag(flags.project, fileInput.project, 'project') || null;
  const logMetrics = Boolean(flags['log-metrics'] && !flags['no-log']);
  const pretty = outputPretty;

  let result;

  switch (command) {
    case 'setup': {
      if (positionals.length > 0) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          `Argumen posisional tidak dikenal pada setup: "${positionals.join(' ')}".`,
          { fixHint: 'Gunakan flag eksplisit seperti --vault, --link, --local, --name, atau --space.' }
        );
      }
      const vault = resolveNonConflictingFlag(flags.vault, fileInput.vault, 'vault') || null;
      const link = resolveNonConflictingFlag(flags.link, fileInput.link, 'link') || null;
      const local = Boolean(
        resolveNonConflictingFlag(
          assertOptionalBool(flags.local, 'local'),
          assertOptionalBool(fileInput.local, 'local'),
          'local'
        )
      );
      const name = resolveNonConflictingFlag(flags.name, fileInput.name, 'name') || null;
      const allowArchiveVal = resolveNonConflictingFlag(
        assertOptionalBool(flags['allow-archive'], 'allow-archive'),
        assertOptionalBool(fileInput.allowArchive, 'allowArchive'),
        'allowArchive'
      );
      result = opSetup({
        vault,
        link,
        local,
        name,
        space,
        cwd: dir || process.cwd(),
        allowArchive: allowArchiveVal ?? true,
      });
      if ((flags.format || 'text') === 'json') {
        process.stdout.write(formatOutput(result));
      } else {
        process.stdout.write(formatSetupText(result));
      }
      return;
    }

    case 'load': {
      if (positionals.length > 0) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          `Argumen posisional tidak dikenal pada load: "${positionals.join(' ')}".`,
          { fixHint: 'Gunakan "ctx-fold load", "-p <proyek>", "--format brief|compact|bundle|json", atau "--copy".' }
        );
      }
      const copy = Boolean(
        resolveNonConflictingFlag(
          assertOptionalBool(flags.copy, 'copy'),
          assertOptionalBool(fileInput.copy, 'copy'),
          'copy'
        )
      );
      const explicitFmt = resolveNonConflictingFlag(flags.format, fileInput.format, 'format') || null;
      const fmt = explicitFmt || (copy ? 'bundle' : 'brief');
      activeFormat = fmt;
      const cFixed = resolveNonConflictingFlag(assertOptionalBool(flags['c-fixed'],'c-fixed'),
        assertOptionalBool(fileInput.cFixed,'c-fixed'),'c-fixed') ?? false;
      result = opLoad({
        cFixed,
        topic: resolveNonConflictingFlag(flags.topic,fileInput.topic,'topic'),
        id: resolveNonConflictingFlag(flags.id,fileInput.id,'id'),
        dir,
        space,
        project,
        cwd: process.cwd(),
        format: fmt,
        maxBytes: fmt === 'compact' ? resolveNonConflictingFlag(
          compactLimit(flags['max-bytes']), compactLimit(fileInput.maxBytes), 'max-bytes'
        ) : undefined,
        maxActiveBytes:
          flags['max-bytes'] !== undefined ? Number(flags['max-bytes']) : (fileInput.maxActiveBytes ?? 8192),
        copy,
        logMetrics,
        pretty,
      });
      process.stdout.write(result._rendered);
      return;
    }

    case 'save': {
      const fmt = resolveNonConflictingFlag(flags.format, fileInput.format, 'format') || 'text';
      activeFormat = fmt;

      const cliYes = assertOptionalBool(flags.yes, 'yes');
      const cliCommit = assertOptionalBool(flags.commit, 'commit');
      const cliDryRun = assertOptionalBool(flags['dry-run'], 'dry-run');
      const cliPaste = assertOptionalBool(flags.paste, 'paste');
      const cliStdin = assertOptionalBool(flags.stdin, 'stdin');
      const cliAllowBatas = assertOptionalBool(flags['allow-batas'], 'allow-batas');

      const jsonCommit = assertOptionalBool(fileInput.commit, 'commit');
      const jsonDryRun = assertOptionalBool(fileInput.dryRun, 'dryRun');
      const jsonPaste = assertOptionalBool(fileInput.paste, 'paste');
      const jsonStdin = assertOptionalBool(fileInput.stdin, 'stdin');
      const jsonAllowBatas = assertOptionalBool(fileInput.allowBatasUpdate, 'allowBatasUpdate');

      if (cliYes === true && cliCommit === false) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          'Konflik flag: "-y" tidak dapat digabungkan dengan "--commit=false".',
          { fixHint: 'Gunakan hanya "-y" untuk menyimpan atau "--commit=false" untuk dry-run.' }
        );
      }
      const cliEffectiveCommit = cliYes === true ? true : cliCommit;
      const effectiveCommit = Boolean(
        resolveNonConflictingFlag(cliEffectiveCommit, jsonCommit, 'commit')
      );
      const effectiveDryRun = Boolean(
        resolveNonConflictingFlag(cliDryRun, jsonDryRun, 'dry-run')
      );
      if (effectiveDryRun && effectiveCommit) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          'Konflik flag: "--dry-run" tidak dapat digabungkan dengan "-y" / "--commit".',
          { fixHint: 'Hapus "-y"/"--commit" untuk pratinjau dry-run, atau hapus "--dry-run" untuk menyimpan permanen.' }
        );
      }

      if (positionals.length > 1) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          `Terlalu banyak argumen posisional pada save: "${positionals.join(' ')}".`,
          { fixHint: 'Berikan tepat satu sumber: --file <adr.md>, --paste, atau --stdin.' }
        );
      }
      if (positionals.length === 1 && flags.file) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          'Konflik sumber: jangan menggabungkan "--file" dengan argumen berkas posisional.',
          { fixHint: 'Gunakan salah satu saja, misal: ctx-fold save --file kandidat-adr.md' }
        );
      }

      const cliFile = flags.file || positionals[0] || undefined;
      const adrFile = resolveNonConflictingFlag(cliFile, fileInput.file, 'file') || null;
      const usePaste = Boolean(resolveNonConflictingFlag(cliPaste, jsonPaste, 'paste'));
      const useStdin = Boolean(resolveNonConflictingFlag(cliStdin, jsonStdin, 'stdin'));
      const hasAdrText = fileInput.adrText !== undefined && fileInput.adrText !== null;

      const sourceCount =
        (adrFile ? 1 : 0) +
        (usePaste ? 1 : 0) +
        (useStdin ? 1 : 0) +
        (hasAdrText ? 1 : 0);

      if (sourceCount === 0) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          'Sumber blok Mini-ADR belum diberikan (wajib tepat satu sumber eksplisit).',
          {
            fixHint:
              'Pilih salah satu: "ctx-fold save --file <adr.md>", "ctx-fold save --paste", atau "ctx-fold save --stdin".',
          }
        );
      }
      if (sourceCount > 1) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          'Sumber blok Mini-ADR ambigu (lebih dari satu sumber diberikan bersamaan).',
          {
            fixHint: 'Gunakan tepat satu di antara --file, --paste, --stdin, atau adrText di --input JSON.',
          }
        );
      }

      const hasCliConfirm = Object.prototype.hasOwnProperty.call(flags, 'confirm-plan');
      const hasJsonConfirm = Object.prototype.hasOwnProperty.call(fileInput, 'confirmPlan');
      const validCliConfirm = hasCliConfirm ? validateConfirmPlanHash(flags['confirm-plan'], 'CLI --confirm-plan') : undefined;
      const validJsonConfirm = hasJsonConfirm ? validateConfirmPlanHash(fileInput.confirmPlan, '--input JSON confirmPlan') : undefined;
      const confirmPlan = resolveNonConflictingFlag(validCliConfirm, validJsonConfirm, 'confirm-plan');

      const stdinText = useStdin ? readAllStdin() : null;
      const allowBatasUpdate = Boolean(
        resolveNonConflictingFlag(cliAllowBatas, jsonAllowBatas, 'allow-batas')
      );

      result = opSave({
        dir,
        space,
        project,
        cwd: process.cwd(),
        adrText: hasAdrText ? fileInput.adrText : null,
        file: adrFile,
        stdinText,
        paste: usePaste,
        commit: effectiveCommit,
        confirmPlan,
        allowBatasUpdate,
        maxClaimChars:
          flags['max-statement-chars'] !== undefined
            ? Number(flags['max-statement-chars'])
            : (fileInput.maxClaimChars ?? null),
        maxActiveUpdateChars:
          flags['max-active-update-chars'] !== undefined
            ? Number(flags['max-active-update-chars'])
            : (fileInput.maxActiveUpdateChars ?? null),
        format: fmt,
        pretty,
      });
      process.stdout.write(result._rendered);
      if (!result.ok) {
        process.exitCode = 1;
      }
      return;
    }

    case 'status': {
      if (positionals.length > 0) {
        throw new CtxFoldError(
          ERROR_CODES.ARGUMEN_TIDAK_SAH,
          `Argumen posisional tidak dikenal pada status: "${positionals.join(' ')}".`,
          { fixHint: 'Jalankan "ctx-fold status" atau "ctx-fold status --format json".' }
        );
      }
      const fmt = resolveNonConflictingFlag(flags.format, fileInput.format, 'format') || 'text';
      activeFormat = fmt;
      result = opStatus({
        dir,
        space,
        project,
        cwd: process.cwd(),
        format: fmt,
        pretty,
      });
      process.stdout.write(result._rendered);
      if (!result.ok) {
        process.exitCode = 1;
      }
      return;
    }

    // --- 10 Operasi Primitif v0.8 (Tetap 100% Utuh) ---
    case 'init': {
      const allowWrite =
        flags['read-only'] === true
          ? false
          : flags['allow-write'] !== undefined
            ? Boolean(flags['allow-write'])
            : fileInput.allowWrite !== undefined
              ? Boolean(fileInput.allowWrite)
              : true;

      result = initWorkspace({
        dir: dir || process.cwd(),
        space,
        allowedRoots: parseList(flags['allowed-roots']) || fileInput.allowedRoots || ['.'],
        allowedExtensions:
          parseList(flags['allowed-extensions']) || fileInput.allowedExtensions || undefined,
        deniedPaths: parseList(flags['denied-paths']) || fileInput.deniedPaths || [],
        allowArchive:
          flags['allow-archive'] !== undefined
            ? Boolean(flags['allow-archive'])
            : Boolean(fileInput.allowArchive),
        allowWrite,
        activeBoard: flags['active-board'] || fileInput.activeBoard || 'AKTIF.md',
        retentionNote: flags['retention-note'] || fileInput.retentionNote || undefined,
        overwrite: Boolean(flags.force || fileInput.force),
      });
      if (!pretty && result?.size) {
        for (let p = 0; p < 3; p++) {
          const len = Buffer.byteLength(formatOutput(result), 'utf8');
          if (result.size.outputBytes === len) break;
          result.size.outputBytes = len;
        }
      }
      break;
    }

    case 'read': {
      const { from, to } = parseLinesFlag(flags);
      result = opRead({
        dir: dir || process.cwd(),
        space,
        path: flags.path || positionals[0] || fileInput.path,
        expectedVersion: flags['expected-version'] ?? fileInput.expectedVersion ?? null,
        expectedRevision: flags['expected-revision'] ?? fileInput.expectedRevision ?? null,
        from: from ?? fileInput.from ?? null,
        to: to ?? fileInput.to ?? null,
        heading: flags.heading ?? fileInput.heading ?? null,
        byteOffset:
          flags['byte-offset'] !== undefined ? Number(flags['byte-offset']) : (fileInput.byteOffset ?? 0),
        maxBytes:
          flags['max-bytes'] !== undefined ? Number(flags['max-bytes']) : (fileInput.maxBytes ?? 4096),
        logMetrics,
        pretty,
      });
      break;
    }

    case 'find': {
      result = opFind({
        dir: dir || process.cwd(),
        space,
        query: flags.query ?? positionals[0] ?? fileInput.query,
        scope: flags.scope ?? fileInput.scope ?? null,
        ignoreCase: Boolean(flags['ignore-case'] || fileInput.ignoreCase),
        context: flags.context !== undefined ? Number(flags.context) : (fileInput.context ?? 2),
        maxBytes:
          flags['max-bytes'] !== undefined ? Number(flags['max-bytes']) : (fileInput.maxBytes ?? 4096),
        maxMatches:
          flags['max-matches'] !== undefined ? Number(flags['max-matches']) : (fileInput.maxMatches ?? 100),
        cursor: flags.cursor !== undefined ? Number(flags.cursor) : (fileInput.cursor ?? 0),
        logMetrics,
        pretty,
      });
      break;
    }

    case 'fold': {
      result = opFold({
        dir: dir || process.cwd(),
        space,
        path: flags.path || positionals[0] || fileInput.path,
        archive: Boolean(flags.archive || fileInput.archive),
        saveMap: flags['no-map'] ? false : (fileInput.saveMap ?? true),
        maxBytes:
          flags['max-bytes'] !== undefined ? Number(flags['max-bytes']) : (fileInput.maxBytes ?? 8192),
        cursor: flags.cursor !== undefined ? Number(flags.cursor) : (fileInput.cursor ?? 0),
        logMetrics,
        pretty,
      });
      break;
    }

    case 'unfold': {
      const { from, to } = parseLinesFlag(flags);
      result = opUnfold({
        dir: dir || process.cwd(),
        space,
        version: flags.version || positionals[0] || fileInput.version,
        path: flags.path ?? fileInput.path ?? null,
        from: from ?? fileInput.from ?? null,
        to: to ?? fileInput.to ?? null,
        heading: flags.heading ?? fileInput.heading ?? null,
        byteOffset:
          flags['byte-offset'] !== undefined ? Number(flags['byte-offset']) : (fileInput.byteOffset ?? 0),
        maxBytes:
          flags['max-bytes'] !== undefined ? Number(flags['max-bytes']) : (fileInput.maxBytes ?? 4096),
        logMetrics,
        pretty,
      });
      if (flags.raw) {
        process.stdout.write(result._rawBytes);
        return;
      }
      break;
    }

    case 'restore': {
      result = opRestore({
        dir: dir || process.cwd(),
        space,
        version: flags.version || positionals[0] || fileInput.version,
        to: flags.to || positionals[1] || fileInput.to,
        logMetrics,
        pretty,
      });
      break;
    }

    case 'changes': {
      result = opChanges({
        dir: dir || process.cwd(),
        space,
        baseline: flags.baseline ?? fileInput.baseline ?? null,
        context: flags.context !== undefined ? Number(flags.context) : (fileInput.context ?? null),
        maxBytes:
          flags['max-bytes'] !== undefined ? Number(flags['max-bytes']) : (fileInput.maxBytes ?? 8192),
        cursor: flags.cursor ?? fileInput.cursor ?? 0,
        logMetrics,
        pretty,
      });
      break;
    }

    case 'record': {
      const recordArgs = {
        dir: dir || process.cwd(),
        space,
        id: flags.id ?? fileInput.id ?? null,
        topic: flags.topic ?? fileInput.topic ?? null,
        expectedTopicRevision:
          flags['expected-topic-revision'] !== undefined
            ? Number(flags['expected-topic-revision'])
            : (fileInput.expectedTopicRevision ?? null),
        expectedTopicVersion:
          flags['expected-topic-version'] ?? fileInput.expectedTopicVersion ?? null,
        active: flags.active ?? fileInput.active ?? null,
        expectedActiveRevision:
          flags['expected-active-revision'] !== undefined
            ? Number(flags['expected-active-revision'])
            : (fileInput.expectedActiveRevision ?? null),
        expectedActiveVersion:
          flags['expected-active-version'] ?? fileInput.expectedActiveVersion ?? null,
        kind: flags.kind ?? fileInput.kind ?? 'Keputusan pemilik',
        date: flags.date ?? fileInput.date ?? null,
        author: flags.author ?? fileInput.author ?? null,
        statement: flags.statement ?? fileInput.statement ?? null,
        scope: flags.scope ?? fileInput.scope ?? null,
        reason: flags.reason ?? fileInput.reason ?? null,
        source: flags.source ?? fileInput.source ?? null,
        relation: flags.relation ?? fileInput.relation ?? null,
        activeSection: flags['active-section'] ?? fileInput.activeSection ?? 'Yang berlaku',
        activeUpdate: flags['active-update'] ?? fileInput.activeUpdate ?? null,
        correction: Boolean(flags.correction || fileInput.correction),
        correctionId: flags['correction-id'] ?? fileInput.correctionId ?? null,
        pretty,
      };

      if (flags['dry-run'] || fileInput.dryRun) {
        result = previewRecord({
          ...recordArgs,
          requireCommittedJournal: false,
          maxStatementChars:
            flags['max-statement-chars'] !== undefined
              ? Number(flags['max-statement-chars'])
              : (fileInput.maxStatementChars ?? null),
          maxActiveUpdateChars:
            flags['max-active-update-chars'] !== undefined
              ? Number(flags['max-active-update-chars'])
              : (fileInput.maxActiveUpdateChars ?? null),
          checkDuplicateClaim: Boolean(flags['check-duplicate-claim'] || fileInput.checkDuplicateClaim),
        });
      } else {
        result = opRecord({
          ...recordArgs,
          recover: Boolean(flags.recover || fileInput.recover),
          reconcileActive: Boolean(flags['reconcile-active'] || fileInput.reconcileActive),
          logMetrics,
        });
      }
      break;
    }

    case 'review': {
      let batasAktif = fileInput.batasAktif ?? null;
      if (flags.batas) {
        try {
          batasAktif = JSON.parse(flags.batas);
        } catch {
          throw new CtxFoldError(
            ERROR_CODES.ARGUMEN_TIDAK_SAH,
            'Parameter --batas harus berupa JSON array yang sah.'
          );
        }
      }
      let closeBatas = fileInput.closeBatas ?? null;
      if (flags['close-batas']) {
        try {
          closeBatas = JSON.parse(flags['close-batas']);
        } catch {
          throw new CtxFoldError(
            ERROR_CODES.ARGUMEN_TIDAK_SAH,
            'Parameter --close-batas harus berupa JSON array yang sah.'
          );
        }
      }
      result = opReview({
        dir: dir || process.cwd(),
        space,
        mode: flags.mode ?? fileInput.mode ?? 'task',
        id: flags.id ?? fileInput.id ?? null,
        task: flags.task ?? fileInput.task ?? null,
        verdict: flags.verdict ?? fileInput.verdict ?? 'BELUM_PASTI',
        authority: flags.authority ?? fileInput.authority ?? 'Hanya menilai',
        evidence: parseList(flags.evidence) || fileInput.evidence || [],
        batasAktif,
        closeBatas,
        actor: flags.actor ?? fileInput.actor ?? null,
        action: flags.action ?? fileInput.action ?? null,
        target: flags.target ?? fileInput.target ?? null,
        evalTime: flags['eval-time'] ?? fileInput.evalTime ?? null,
        evaluatorVersion:
          flags['evaluator-version'] ?? fileInput.evaluatorVersion ?? 'ctx-fold-0.8',
        expectedBaseline: flags['expected-baseline'] ?? fileInput.expectedBaseline ?? null,
        expectedInventory: flags['expected-inventory'] ?? fileInput.expectedInventory ?? null,
        expectedState: flags['expected-state'] ?? fileInput.expectedState ?? null,
        handledAllChanges: Boolean(flags['handled-all-changes'] || fileInput.handledAllChanges),
        note: flags.note ?? fileInput.note ?? null,
        checkReuse: flags['check-reuse'] ?? fileInput.checkReuse ?? null,
        inspect: flags.inspect ?? fileInput.inspect ?? null,
        logMetrics,
        pretty,
      });
      break;
    }

    case 'purge': {
      result = opPurge({
        dir: dir || process.cwd(),
        space,
        version: flags.version ?? fileInput.version ?? null,
        path: flags.path ?? fileInput.path ?? null,
        logMetrics,
        pretty,
      });
      break;
    }

    default:
      throw new CtxFoldError(
        ERROR_CODES.ARGUMEN_TIDAK_SAH,
        `Operasi tidak dikenal: "${command}". Jalankan --help untuk 4 perintah harian atau --help-all untuk daftar lengkap.`
      );
  }

  process.stdout.write(formatOutput(result));
  if (result && result.ok === false) {
    process.exitCode = 1;
  }
}

try {
  run();
} catch (err) {
  if (err instanceof CtxFoldError) {
    const payload = err.toJSON();
    if (activeDailyCommand === 'load' && activeFormat === 'compact') {
      process.stderr.write(formatDailyError(payload));
    } else if (activeDailyCommand && activeFormat !== 'json') {
      process.stdout.write(formatDailyError(payload));
    } else {
      process.stdout.write(formatOutput(payload));
    }
    process.exitCode = 1;
  } else {
    const internalPayload = {
      ok: false,
      status: 'GALAT_INTERNAL',
      code: 'GALAT_INTERNAL',
      message: err?.message || String(err),
    };
    if (activeDailyCommand === 'load' && activeFormat === 'compact') {
      process.stderr.write(formatDailyError(internalPayload));
    } else if (activeDailyCommand && activeFormat !== 'json') {
      process.stdout.write(formatDailyError(internalPayload));
    } else {
      process.stdout.write(formatOutput(internalPayload));
    }
    process.exitCode = 2;
  }
}
