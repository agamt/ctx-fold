// Pure Mini-ADR parser & fail-closed validator with self-correcting fixHint messages.
// Supports flat bullet blocks produced by both basic and frontier AI models (local or web).

export const VALID_ADR_TYPES = Object.freeze(['DECISION', 'CONSTRAINT', 'OPEN-LOOP', 'SUPERSEDE']);

export const DEFAULT_ADR_LIMITS = Object.freeze({
  maxClaimChars: 260,
  maxActiveUpdateChars: 300,
  maxReasonChars: 300,
  maxScopeChars: 240,
});

const TYPE_TO_KIND = Object.freeze({
  DECISION: 'Keputusan pemilik',
  CONSTRAINT: 'Batasan dan larangan',
  'OPEN-LOOP': 'Pertanyaan terbuka',
  SUPERSEDE: 'Penggantian keputusan',
});

const TYPE_TO_SECTION = Object.freeze({
  DECISION: 'Yang berlaku',
  CONSTRAINT: 'Batas',
  'OPEN-LOOP': 'Belum diputuskan',
  SUPERSEDE: 'Yang berlaku',
});

const VALID_SECTIONS = new Set(['Yang berlaku', 'Batas', 'Belum diputuskan', 'Rujukan', 'Tujuan', 'Titik lanjut']);

export function normalizeClaimText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\r?\n/g, ' ')
    .replace(/[.,;:!?()[\]{}"'`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanOptional(val) {
  if (val === undefined || val === null) return null;
  const trimmed = String(val).trim();
  if (trimmed === '' || trimmed === '-' || trimmed.toLowerCase() === 'kosong') return null;
  return trimmed;
}

/**
 * Strip at most ONE balanced pair of surrounding backticks (`...`) on ID or Target only.
 * Rejects unbalanced or multiple backticks by leaving them intact for strict validation.
 */
function stripSingleBalancedBackticks(val) {
  if (!val) return val;
  const s = String(val).trim();
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`')) {
    const inner = s.slice(1, -1);
    if (!inner.includes('`')) {
      return inner.trim();
    }
  }
  return s;
}

function stripOuterCodeFences(rawText) {
  const lines = String(rawText || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
      continue;
    }
    kept.push(line);
  }
  return kept;
}

function parseTargetField(rawTarget) {
  if (!rawTarget) return { topic: null, sectionOverride: null };
  const parts = String(rawTarget).split('|').map((s) => s.trim()).filter(Boolean);
  let topic = parts[0] ? stripSingleBalancedBackticks(parts[0]) : null;
  let sectionOverride = null;
  for (let i = 1; i < parts.length; i++) {
    const m = parts[i].match(/^(?:papan|section)\s*[:=]\s*(.+)$/i);
    if (m) {
      const val = cleanOptional(m[1]);
      if (val) sectionOverride = val;
    }
  }
  if (topic) {
    topic = topic.replace(/\\/g, '/').replace(/^\.\//, '');
  }
  return { topic, sectionOverride };
}

function mapFieldKey(rawKey) {
  const k = rawKey.toLowerCase().replace(/\*/g, '').replace(/\s+/g, ' ').trim();
  if (k === 'id') return 'id';
  if (k === 'klaim' || k === 'claim') return 'claim';
  if (k === 'syarat' || k === 'cakupan' || k === 'scope' || k === 'berlaku ketika') return 'scope';
  if (k === 'pihak' || k === 'author' || k === 'oleh') return 'author';
  if (k === 'alasan' || k === 'reason') return 'reason';
  if (k === 'sumber' || k === 'source') return 'source';
  if (k === 'target') return 'target';
  if (k === 'papan' || k === 'section') return 'section';
  if (k === 'relasi' || k === 'menggantikan' || k === 'hubungan' || k === 'relation') return 'relation';
  if (k === 'tanggal' || k === 'date') return 'date';
  if (k === 'ringkasan papan' || k === 'active update' || k === 'active-update') return 'activeUpdate';
  return null;
}

/**
 * Match a sub-bullet field line, distinguishing bold labels (**Klaim:** val / **Klaim**: val)
 * from bold values (Klaim: **val**). Never strips opening ** from the value!
 */
function matchFieldLine(line) {
  // Bold label: "  - **Klaim:** value" or "  - **Klaim**: value"
  const boldLabel = line.match(/^\s+[-*]\s*\*\*([A-Za-z][A-Za-z\s-]{0,30}?)(?:\*\*\s*:\s*|:\s*\*\*\s*)(.*)$/);
  if (boldLabel) {
    return { rawKey: boldLabel[1], rawValue: boldLabel[2] };
  }
  // Plain label: "  - Klaim: value"
  const plainLabel = line.match(/^\s+[-*]\s*([A-Za-z][A-Za-z\s-]{0,30}?)\s*:\s*(.*)$/);
  if (plainLabel) {
    return { rawKey: plainLabel[1], rawValue: plainLabel[2] };
  }
  return null;
}

/**
 * Parse flat Mini-ADR text into structured entries ready for previewRecord / opRecord.
 * Tolerates surrounding AI prose and ```markdown code fences, but validates every extracted block strictly.
 */
export function parseMiniAdr(rawText, options = {}) {
  const limits = {
    maxClaimChars: options.maxClaimChars ?? DEFAULT_ADR_LIMITS.maxClaimChars,
    maxActiveUpdateChars: options.maxActiveUpdateChars ?? DEFAULT_ADR_LIMITS.maxActiveUpdateChars,
    maxReasonChars: options.maxReasonChars ?? DEFAULT_ADR_LIMITS.maxReasonChars,
    maxScopeChars: options.maxScopeChars ?? DEFAULT_ADR_LIMITS.maxScopeChars,
  };
  const defaultSource = options.defaultSource || `sesi-${new Date().toISOString().slice(0, 10)}`;
  const activeBoardName = String(options.activeBoard || 'AKTIF.md').replace(/\\/g, '/').toLowerCase();

  const lines = stripOuterCodeFences(rawText);
  const blocks = [];
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const headerMatch = line.match(/^\s*[-*]\s*\[\s*TYPE\s*:\s*([^\]]+?)\s*\](?:\s*\[\s*ID\s*:\s*([^\]]+?)\s*\])?\s*$/i);
    if (headerMatch) {
      if (current) blocks.push(current);
      current = {
        startLine: i + 1,
        rawType: headerMatch[1].trim().toUpperCase(),
        inlineId: headerMatch[2] ? headerMatch[2].trim() : null,
        fields: {},
        fieldLines: {},
        extraErrors: [],
      };
      continue;
    }

    if (!current) continue;

    // Empty line ends current block only if next non-empty line is not an indented sub-bullet
    if (line.trim() === '') {
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx].trim() === '') nextIdx++;
      if (nextIdx >= lines.length || !/^\s+[-*]\s+/.test(lines[nextIdx])) {
        blocks.push(current);
        current = null;
      }
      continue;
    }

    // Sub-bullet field
    const fieldMatch = matchFieldLine(line);
    if (fieldMatch) {
      const mapped = mapFieldKey(fieldMatch.rawKey);
      if (mapped) {
        if (mapped in current.fields) {
          current.extraErrors.push({
            line: i + 1,
            code: 'FIELD_DUPLIKAT',
            message: `Field "${mapped}" muncul lebih dari satu kali dalam satu blok (baris ${current.fieldLines[mapped]} dan baris ${i + 1}).`,
            fixHint: 'Hapus salah satu baris duplikat (termasuk alias seperti Klaim/Claim atau Syarat/Scope).',
          });
        } else {
          current.fields[mapped] = fieldMatch.rawValue.trim();
          current.fieldLines[mapped] = i + 1;
        }
      }
      continue;
    }

    // Indented non-bullet continuation line inside a block -> fail closed (prevent silent truncation!)
    if (/^\s+/.test(line)) {
      current.extraErrors.push({
        line: i + 1,
        code: 'MULTI_BARIS_DITOLAK',
        message: `Baris lanjutan multi-baris tidak diizinkan pada baris ${i + 1}: "${line.trim().slice(0, 60)}".`,
        fixHint: 'Satukan seluruh nilai field menjadi satu baris penuh tanpa ganti baris.',
      });
      continue;
    }

    // Non-indented text ends current block (ignores trailing AI commentary)
    blocks.push(current);
    current = null;
  }
  if (current) blocks.push(current);

  const errors = [];
  if (blocks.length === 0) {
    errors.push({
      line: 1,
      code: 'ADR_KOSONG',
      message: 'Tidak ditemukan blok Mini-ADR dengan header "- [TYPE: ...]".',
      fixHint:
        'Awali setiap entri dengan "- [TYPE: DECISION | CONSTRAINT | OPEN-LOOP | SUPERSEDE]" diikuti bullet ID, Klaim, Syarat, Alasan, Target, dan Relasi.',
    });
    return { ok: false, rawCount: 0, entries: [], errors };
  }

  const entries = [];
  for (const blk of blocks) {
    const blkErrors = [...blk.extraErrors];
    const pushErr = (lineNum, code, message, fixHint) => {
      blkErrors.push({ line: lineNum, code, message, fixHint });
    };

    if (!VALID_ADR_TYPES.includes(blk.rawType)) {
      pushErr(
        blk.startLine,
        'TYPE_TIDAK_SAH',
        `Tipe "${blk.rawType}" tidak sah.`,
        `Gunakan salah satu dari: ${VALID_ADR_TYPES.join(', ')}.`
      );
    }

    if (blk.inlineId && 'id' in blk.fields) {
      pushErr(
        blk.fieldLines.id || blk.startLine,
        'FIELD_DUPLIKAT',
        `Field "id" muncul lebih dari satu kali (header baris ${blk.startLine} dan baris ${blk.fieldLines.id}).`,
        'Cantumkan ID hanya sekali (di header atau di bullet "- ID:").'
      );
    }

    const rawId = cleanOptional(blk.fields.id || blk.inlineId);
    const id = rawId ? stripSingleBalancedBackticks(rawId) : null;
    if (!id) {
      pushErr(
        blk.startLine,
        'ID_WAJIB',
        'Field "ID:" wajib diisi.',
        'Tambahkan baris "  - ID: <kode-unik>" (mis. D1, B1, A3). Cek lastId dari keluaran "ctx-fold load".'
      );
    } else if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,48}$/.test(id)) {
      pushErr(
        blk.fieldLines.id || blk.startLine,
        'ID_TIDAK_SAH',
        `Format ID "${id}" tidak sah.`,
        'Gunakan hanya huruf, angka, titik, garis bawah, atau tanda hubung tanpa spasi (mis. A3 atau K1-2).'
      );
    }

    const claim = cleanOptional(blk.fields.claim);
    if (!claim) {
      pushErr(
        blk.startLine,
        'KLAIM_WAJIB',
        'Field "Klaim:" wajib diisi.',
        'Tambahkan 1 kalimat padat pada baris "  - Klaim: ..." (pertahankan kata wajib/boleh/hanya/kecuali).'
      );
    } else if (claim.length > limits.maxClaimChars) {
      pushErr(
        blk.fieldLines.claim || blk.startLine,
        'KLAIM_TERLALU_PANJANG',
        `Klaim melebihi batas ${limits.maxClaimChars} karakter (${claim.length} karakter).`,
        `Ringkas Klaim menjadi 1 kalimat padat <= ${limits.maxClaimChars} karakter tanpa menghilangkan syarat/pengecualian.`
      );
    }

    const scope = cleanOptional(blk.fields.scope);
    if (scope && scope.length > limits.maxScopeChars) {
      pushErr(
        blk.fieldLines.scope || blk.startLine,
        'SYARAT_TERLALU_PANJANG',
        `Syarat melebihi batas ${limits.maxScopeChars} karakter (${scope.length} karakter).`,
        `Ringkas Syarat menjadi <= ${limits.maxScopeChars} karakter.`
      );
    }

    const reason = cleanOptional(blk.fields.reason);
    if (reason && reason.length > limits.maxReasonChars) {
      pushErr(
        blk.fieldLines.reason || blk.startLine,
        'ALASAN_TERLALU_PANJANG',
        `Alasan melebihi batas ${limits.maxReasonChars} karakter (${reason.length} karakter).`,
        `Ringkas Alasan menjadi 1 kalimat <= ${limits.maxReasonChars} karakter.`
      );
    }

    const { topic, sectionOverride } = parseTargetField(cleanOptional(blk.fields.target));
    if (!topic) {
      pushErr(
        blk.startLine,
        'TARGET_WAJIB',
        'Field "Target:" wajib diisi (contoh: topik/umum.md).',
        'Isi "  - Target: topik/<nama>.md" (lihat daftar topik dari "ctx-fold load").'
      );
    } else if (topic.includes('`')) {
      pushErr(
        blk.fieldLines.target || blk.startLine,
        'TARGET_TIDAK_SAH',
        `Target "${topic}" mengandung karakter backtick yang tidak seimbang.`,
        'Tulis jalur topik tanpa backtick atau dengan sepasang backtick utuh, mis. topik/umum.md.'
      );
    } else if (topic.toLowerCase() === activeBoardName || topic.toLowerCase().endsWith('/' + activeBoardName)) {
      pushErr(
        blk.fieldLines.target || blk.startLine,
        'TARGET_PAPAN_AKTIF_DITOLAK',
        `Target tidak boleh menunjuk langsung ke papan aktif ("${topic}").`,
        'Arahkan Target ke berkas riwayat topik (mis. topik/umum.md). CLI akan memperbarui AKTIF.md secara otomatis.'
      );
    } else if (!topic.toLowerCase().endsWith('.md')) {
      pushErr(
        blk.fieldLines.target || blk.startLine,
        'TARGET_EKSTENSI_SALAH',
        `Target "${topic}" harus berupa berkas Markdown (.md).`,
        'Gunakan berkas berakhiran .md di dalam folder topik/, misalnya topik/umum.md.'
      );
    }

    const explicitSection = cleanOptional(blk.fields.section) || sectionOverride;
    const activeSection = explicitSection || TYPE_TO_SECTION[blk.rawType] || 'Yang berlaku';
    if (explicitSection && !VALID_SECTIONS.has(explicitSection)) {
      pushErr(
        blk.fieldLines.section || blk.fieldLines.target || blk.startLine,
        'PAPAN_TIDAK_SAH',
        `Bagian papan "${explicitSection}" tidak dikenal.`,
        `Gunakan salah satu: ${Array.from(VALID_SECTIONS).join(', ')}.`
      );
    }

    const relation = cleanOptional(blk.fields.relation);
    let supersededTargetId = null;
    let isCorrection = false;
    let correctionTargetId = null;

    if (blk.rawType === 'SUPERSEDE') {
      if (!relation) {
        pushErr(
          blk.startLine,
          'RELASI_WAJIB_SUPERSEDE',
          'Entri bertipe SUPERSEDE wajib mengisi field "Relasi:".',
          'Tambahkan baris "  - Relasi: Menggantikan <ID-lama>" agar keputusan lama tidak konflik diam-diam.'
        );
      } else {
        const supMatch = relation.match(/^menggantikan\s+([A-Za-z0-9][A-Za-z0-9._-]{0,48})$/i);
        if (!supMatch) {
          pushErr(
            blk.fieldLines.relation || blk.startLine,
            'RELASI_SUPERSEDE_TIDAK_SAH',
            `Relasi SUPERSEDE "${relation}" tidak sah (wajib tepat satu relasi utuh "Menggantikan <ID>").`,
            'Isi "  - Relasi: Menggantikan <ID-lama>" tanpa tambahan relasi lain.'
          );
        } else {
          supersededTargetId = supMatch[1];
          if (id && supersededTargetId === id) {
            pushErr(
              blk.fieldLines.relation || blk.startLine,
              'RELASI_DIRI_SENDIRI',
              `Entri SUPERSEDE "${id}" tidak boleh menggantikan dirinya sendiri.`,
              'Gunakan ID baru untuk entri pengganti dan arahkan Relasi ke ID lama yang digantikan.'
            );
          }
        }
      }
    } else if (relation) {
      // N1: Reject operational "Menggantikan <ID>" relation on any non-SUPERSEDE type (case-insensitive)
      if (/(?:^|[;,\s])menggantikan\s+[A-Za-z0-9][A-Za-z0-9._-]*/i.test(relation)) {
        pushErr(
          blk.fieldLines.relation || blk.startLine,
          'RELASI_MENGGANTIKAN_NON_SUPERSEDE',
          `Relasi operasional "${relation}" tidak diizinkan pada entri bertipe ${blk.rawType} (hanya SUPERSEDE yang boleh menggantikan aturan).`,
          'Ubah TYPE menjadi SUPERSEDE jika ingin menggantikan aturan lama, atau hapus relasi "Menggantikan <ID>".'
        );
      } else {
        const corrMatch = relation.match(/^(?:mengoreksi|koreksi)\s+([A-Za-z0-9][A-Za-z0-9._-]{0,48})(?:\s*;\s*(.+))?$/i);
        if (corrMatch) {
          isCorrection = true;
          correctionTargetId = corrMatch[1];
        }
      }
    }

    const author = cleanOptional(blk.fields.author) || 'Pemilik';
    const source = cleanOptional(blk.fields.source) || defaultSource;
    const date = cleanOptional(blk.fields.date);
    const customActiveUpdate = cleanOptional(blk.fields.activeUpdate);
    const estimatedActiveUpdate = customActiveUpdate || (claim && id ? `${claim} (${id}).` : null);

    if (estimatedActiveUpdate && estimatedActiveUpdate.length > limits.maxActiveUpdateChars) {
      pushErr(
        blk.fieldLines.activeUpdate || blk.fieldLines.claim || blk.startLine,
        'ACTIVE_UPDATE_TERLALU_PANJANG',
        `Ringkasan untuk AKTIF.md melebihi batas ${limits.maxActiveUpdateChars} karakter (${estimatedActiveUpdate.length} karakter).`,
        `Ringkas Klaim atau tambahkan "  - Ringkasan papan: ..." <= ${limits.maxActiveUpdateChars} karakter.`
      );
    }

    if (customActiveUpdate && /[\r\n]/.test(customActiveUpdate)) {
      pushErr(
        blk.startLine,
        'MULTI_BARIS_DITOLAK',
        'Ringkasan papan aktif harus satu baris tanpa ganti baris.',
        'Satukan teks ringkasan menjadi satu baris.'
      );
    }

    const kind = isCorrection ? 'Koreksi' : (TYPE_TO_KIND[blk.rawType] || 'Keputusan pemilik');

    if (blkErrors.length > 0) {
      errors.push(...blkErrors);
    } else {
      entries.push({
        startLine: blk.startLine,
        type: blk.rawType,
        id,
        kind,
        date,
        author,
        statement: claim,
        scope,
        reason,
        source,
        relation,
        topic,
        activeSection,
        // Keep explicit user override distinct so planner can bind default summary to effectiveEntryId (e.g. D1-K1)
        customActiveUpdate,
        activeUpdate: estimatedActiveUpdate,
        isCorrection,
        correctionTargetId,
        supersededTargetId,
      });
    }
  }

  return {
    ok: errors.length === 0,
    rawCount: blocks.length,
    entries,
    errors,
  };
}
