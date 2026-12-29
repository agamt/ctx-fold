import { renderCompact } from './compact.mjs';

export function buildReceiptLine({ spaceId, activeRevision, hasBatas, topicNames }) {
  const revLabel = activeRevision !== null && activeRevision !== undefined ? String(activeRevision) : '-';
  const batasLabel = hasBatas ? 'ada' : 'kosong';
  const topikLabel = topicNames.length > 0 ? topicNames.join(', ') : '-';
  return `[ctx-fold: loaded | ruang=${spaceId} | AKTIF rev=${revLabel} | Batas=${batasLabel} | topik: ${topikLabel}]`;
}

export function formatLoadBrief(data) {
  const lines = [];
  lines.push(data.receipt);
  lines.push(`Sumber: ${data.source} | Lokasi memori: ${data.memoryDir}`);
  if (data.pendingTransactionsCount > 0) {
    lines.push(`PERINGATAN: ada ${data.pendingTransactionsCount} transaksi tertunda. Jalankan "ctx-fold record --dir "${data.memoryDir}" --space ${data.space} --recover" jika perlu.`);
  }
  lines.push('');
  lines.push(`=== ${data.activeBoard.path} ===`);
  if (data.activeBoard.exists) {
    lines.push(data.activeBoard.content.trimEnd());
    if (data.activeBoard.batasOutsideWindow) {
      lines.push('=== BATAS WAJIB (UTUH) ===', data.activeBoard.batasBlock);
    }
    if (data.activeBoard.truncated) {
      lines.push(`[... terpotong pada ${data.activeBoard.returnedBytes}/${data.activeBoard.totalBytes} byte; buka penuh dengan read bila perlu ...]`);
    }
  } else {
    lines.push('(belum ada berkas papan aktif)');
  }
  lines.push('');
  lines.push('=== INDEKS TOPIK (Tier 0 — isi penuh tidak dimuat) ===');
  if (data.topics.length === 0) {
    lines.push('(belum ada berkas di topik/)');
  } else {
    for (const t of data.topics) {
      const rev = t.revision !== null && t.revision !== undefined ? `rev=${t.revision}` : 'rev=-';
      const last = t.lastId ? `lastId=${t.lastId}` : 'lastId=-';
      lines.push(`- ${t.path} (${rev}, ${last}, ${t.bytes}B)`);
    }
  }
  if (data.otherMarkdownFiles && data.otherMarkdownFiles.length > 0) {
    lines.push('');
    lines.push('=== BERKAS .MD LAIN DI ROOT ===');
    for (const f of data.otherMarkdownFiles) {
      const rev = f.revision !== null && f.revision !== undefined ? `rev=${f.revision}` : 'rev=-';
      lines.push(`- ${f.path} (${rev}, ${f.bytes}B)`);
    }
  }
  if (data.warnings && data.warnings.length > 0) {
    lines.push('');
    lines.push('=== PERINGATAN INDEKS ===');
    for (const w of data.warnings) {
      lines.push(`- [${w.code}] ${w.path}: ${w.reason}`);
    }
  }
  lines.push('');
  lines.push('Petunjuk: Tarik isi topik/*.md hanya jika relevan. Jangan ubah file saat memuat.');
  return lines.join('\n') + '\n';
}

export function formatLoadBundle(data) {
  const lines = [];
  lines.push('# Bundel Konteks ctx-fold (Siap Tempel ke Web AI)');
  lines.push('');
  lines.push('Awali jawaban pertamamu dengan 1 baris struk persis ini:');
  lines.push(data.receipt);
  lines.push('');
  lines.push('## Aturan Singkat Sesi Ini');
  lines.push('- Gunakan konteks di bawah sebagai acuan aktif. Bedakan keputusan final, usulan, dan hal yang masih terbuka.');
  lines.push('- Jangan mengaku membaca berkas topik yang isinya belum ditempel di chat ini; minta pengguna menempelkannya jika perlu.');
  lines.push('- Saat pengguna mengetik `cf:save` (checkpoint/akhir chat), keluarkan HANYA blok Mini-ADR berikut (buang debat batal, log panjang, dan pengulangan):');
  lines.push('```markdown');
  lines.push('- [TYPE: DECISION]');
  lines.push('  - ID: D1');
  lines.push('  - Klaim: <1 kalimat padat <= 260 karakter; jaga kata wajib/boleh/hanya/kecuali>');
  lines.push('  - Syarat: <cakupan/masa berlaku, atau ->');
  lines.push('  - Alasan: <1 kalimat alasan, atau ->');
  lines.push('  - Target: topik/umum.md');
  lines.push('  - Relasi: <kosong jika baru, atau: Menggantikan/Mengoreksi/Mengecualikan ID>');
  lines.push('```');
  lines.push('Tipe sah: `DECISION`, `CONSTRAINT` (masuk **Batas**), `OPEN-LOOP` (masuk **Belum diputuskan**), `SUPERSEDE` (wajib `Relasi`).');
  lines.push('');
  lines.push(`## Isi ${data.activeBoard.path}`);
  if (data.activeBoard.exists) {
    lines.push(data.activeBoard.content.trimEnd());
    if (data.activeBoard.batasOutsideWindow) {
      lines.push('=== BATAS WAJIB (UTUH) ===', data.activeBoard.batasBlock);
    }
    if (data.activeBoard.truncated) {
      lines.push(`\n[... terpotong pada ${data.activeBoard.returnedBytes}/${data.activeBoard.totalBytes} byte ...]`);
    }
  } else {
    lines.push('(belum ada papan aktif)');
  }
  lines.push('');
  lines.push('## Indeks Topik');
  if (data.topics.length === 0) {
    lines.push('- (kosong)');
  } else {
    for (const t of data.topics) {
      const rev = t.revision !== null && t.revision !== undefined ? `rev=${t.revision}` : 'rev=-';
      const last = t.lastId ? `lastId=${t.lastId}` : 'lastId=-';
      lines.push(`- ${t.path} (${rev}, ${last})`);
    }
  }
  return lines.join('\n') + '\n';
}

export function formatLoadOutput(data, format = 'brief', pretty = true) {
  if (format === 'compact') {
    return renderCompact(data);
  }
  if (format === 'json') {
    return pretty ? JSON.stringify(data, null, 2) + '\n' : JSON.stringify(data) + '\n';
  }
  if (format === 'bundle') {
    return formatLoadBundle(data);
  }
  return formatLoadBrief(data);
}
