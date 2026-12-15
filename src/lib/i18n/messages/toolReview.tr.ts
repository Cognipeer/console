/**
 * Araçlar ekranları: bir MCP aracının listelediği aksiyonların incelenmesi (yeni veya değişen tanım onay bekler) ve
 * çağıran header'larını kabul eden bir aracın ilettiği header adları. `tr.ts` içinde `toolReview` olarak kayıtlı;
 * ikizi `toolReview.en.ts`.
 */
export const toolReviewTr = {
  title: 'İnceleme bekleyen aksiyonlar',
  body: 'Üst sunucu bu aksiyonları ekledi veya değiştirdi. Siz onaylayana kadar ajanlar kullanamaz ve test sekmesinden çalıştırılamaz.',
  reason: {
    new: 'Yeni aksiyon',
    changed: 'Onaylandıktan sonra değişti',
    scan: 'Tarama işaretledi: yönetici incelemesi gerekir',
  },
  approved: 'Onaylı tanım',
  pending: 'İnceleme bekleyen tanım',
  showSchema: 'Girdi şemasını göster',
  hideSchema: 'Girdi şemasını gizle',
  findings: 'Taramanın bulduğu',
  approve: 'Onayla',
  reject: 'Reddet',
  approveAll: 'İşaretlenmemiş olanların hepsini onayla',
  rejected: {
    title: 'Reddedilen aksiyonlar',
    body: 'Bu aksiyonlar kapalı. Etkinleştirmek, reddettiğiniz tanım için açar.',
  },
  enable: 'Etkinleştir',
  stale: 'Tanım gösterildikten sonra değişti. Yeniden inceleyin.',
  adminRequired: 'İşaretli bir tanımı onaylamak için Araçlar yönetici izni gerekir. Reddedebilirsiniz.',
  heldNotice: 'Bu aksiyon inceleme bekliyor ve çalıştırılmadı.',
  badge: '{count} inceleme bekliyor',
  since: '{time} tarihinden beri',
  approvedDone: 'Onaylandı: {names}',
  rejectedDone: 'Reddedildi: {names}',
  enabledDone: 'Etkinleştirildi: {names}',
  headers: {
    title: 'Çalışma zamanı header’ları',
    switch: 'Çağıran header’larını kabul et',
    description: 'API, A2A ve gerçek zamanlı çağıranların istek başına header’ları üst sunucuya iletmesine izin verir.',
    save: 'Kaydet',
    saved: 'Çalışma zamanı header politikası kaydedildi',
    failed: 'Çalışma zamanı header politikası güncellenemedi',
    names: {
      label: 'İletilecek başlık adları',
      help: 'Yalnızca burada listelediğiniz başlıklar aracın üst sunucusuna iletilir. Ad yoksa hiçbir çağıran başlığı iletilmez.',
      required: 'Çağıran başlıklarını kabul etmek için en az bir başlık adı yazın.',
      placeholder: 'örn. X-Request-Region',
    },
  },
};
