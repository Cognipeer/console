import type { helpEn } from './help.en';

/** `help` (bkz. help.en.ts): Yardım menüsü, son başarısız istekler ve gösterge paneli hata sayfası. */
export const helpTr: typeof helpEn = {
  menuLabel: 'Yardım',
  docs: 'Dokümantasyon',
  docsHint: 'Bu sayfanın rehberi',
  diagnostics: 'Tanılama',
  diagnosticsHint: 'Kurulumunuzun sağlığını kontrol edin',
  support: 'Destek\'e yaz',
  supportHint: 'Cognipeer Destek\'te talep açın',
  supportHintWithErrors: 'Son hatalarınız otomatik eklenir',
  recentErrors: 'Son hatalar',
  reference: 'Referans',
  copyReference: 'Referansı kopyala',
  copied: 'Kopyalandı',
  whatToDo: 'Ne yapmalı?',
  topics: {
    session: 'Oturum sorunu',
    permission: 'Yetki yok',
    licence: 'Lisansınızda yok',
    limit: 'Plan limitine ulaşıldı',
    rateLimit: 'Çok fazla istek',
    server: 'Sunucu hatası',
    request: 'İstek reddedildi',
  },
  supportSummary: 'Konsoldan açıldı. Son başarısız istek sayısı: {count}',
  errorPage: {
    title: 'Bu sayfa yüklenemedi',
    body: 'Tekrar deneyin. Sorun sürerse Destek\'e bildirin; hata ayrıntıları ve başarısız isteklerin referansları otomatik eklenir.',
    bodyNoSupport: 'Tekrar deneyin. Sorun sürerse aşağıdaki referansı yöneticinize iletin.',
    retry: 'Tekrar dene',
    report: 'Destek\'e bildir',
    reportFailed: 'Destek açılamadı. Tekrar deneyin ya da referansı yöneticinize iletin.',
  },
};
