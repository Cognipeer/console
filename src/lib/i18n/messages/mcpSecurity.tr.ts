/**
 * MCP ekranlarının güvenlikle ilgili metinleri: üst sunucunun gönderdiği talimatlar (araç tanımı gibi incelemeye
 * alınır), MCP yönetici yetkisi gereken işlemler, izleme ekranındaki guardrail göstergesi, genel yol ipucu, paylaşılan
 * sandbox notu ve içeriği gizlenen istek günlüğü satırı. `tr.ts` içinde `mcpSecurity` olarak kayıtlı; ikizi
 * `mcpSecurity.en.ts`.
 */
export const mcpSecurityTr = {
  instructions: {
    title: 'Sunucu talimatları değişti',
    body: 'Üst sunucu farklı talimatlar gönderdi. Siz onaylayana kadar istemcilere sunulmaz.',
    reason: {
      new: 'Yeni talimatlar',
      changed: 'Değişen talimatlar',
      scan: 'Tarama işaretledi: incelemeniz gerekir',
    },
    approved: 'Onaylı metin (şu an sunulan)',
    approvedNone: 'Şu an üst sunucudan gelen talimat sunulmuyor.',
    pending: 'İnceleme bekleyen metin',
    noText: 'Bekleyen bir metin olduğunu görebilirsiniz, metni yalnızca düzenleyiciler okuyabilir.',
    approve: 'Talimatları onayla',
    reject: 'Talimatları reddet',
    stale: 'Talimatlar gösterildikten sonra değişti. Yeniden inceleyin.',
    policyHint:
      '"Onayla" politikası değişen talimatları değişen araçlar gibi bekletir; "bildir" kabul eder (işaretli metin her zaman bekler).',
    since: '{time} tarihinden beri',
    length: '{count} karakter',
    findings: 'Taramanın bulduğu',
    guardrailFinding: 'Guardrail tarafından bulundu',
    heldByGuardrail: 'Guardrail tarafından tutuluyor: onaylamak MCP yönetici erişimi gerektirir',
    rejectNote: 'Reddetmek onaylı metni korur ve bu metni bir daha öne sürmez.',
    approvedDone: 'Talimatlar onaylandı',
    rejectedDone: 'Talimatlar reddedildi',
  },
  adminRequired: {
    toolChangePolicy:
      '"Bildir" moduna geçmek, üst sunucunun araç tanımlarını ve talimatlarını inceleme olmadan değiştirmesine izin verir. MCP yönetici yetkisi gerekir.',
    toolReview:
      'Bu öğe taramada işaretlendi ya da istek sunucunun listelediği şeyi de değiştiriyor. Onaylamak için MCP yönetici yetkisi gerekir. Yine de reddedebilirsiniz.',
    lowerCaution:
      'Bir aracı salt okunur, yıkıcı olmayan veya kapalı dünya olarak işaretlemek ajanların daha az sormasına yol açtığı için MCP yönetici yetkisi gerekir.',
    publicExposure: 'Bir sunucuyu genel adresinden yayınlamak için MCP yönetici yetkisi gerekir.',
    subprocess: 'Bir paketi bu ana makinede süreç olarak çalıştırmak için MCP yönetici yetkisi gerekir.',
    stdioSource: 'Kalıcı bir sandbox yoksa paket sunucuları için MCP yönetici yetkisi gerekir.',
    browser: 'Tarayıcı sağlayıcısı için MCP yönetici yetkisi gerekir.',
    hubPublic: 'Bir hub’ı genel adresinden yayınlamak için MCP yönetici yetkisi gerekir.',
  },
  guardrail: {
    column: 'Guardrail',
    none: 'Koruma yok',
    noneHint: 'Bu sunucunun çağrıları bir guardrail tarafından denetlenmiyor.',
    missing: 'Guardrail bulunamadı',
    missingHint:
      'Bu sunucu artık var olmayan "{key}" guardrail’ine bağlı: çağrıları denetlenmiyor. Başka bir guardrail seçin.',
    monitorOnly: 'Yalnızca izleme',
    monitorOnlyHint: 'Yalnızca izleme: bulgular kaydedilir, hiçbir şey engellenmez.',
    defaultCheck: 'Varsayılan sonuç denetimi (yalnızca izler)',
    defaultCheckHint:
      'Yeni sunucular, sonuçlardaki gizli yönergeleri ve kimlik bilgilerini kaydeden bir denetimle başlar. Hiçbir şeyi engellemez. Başka bir guardrail seçin veya buradan kapatın.',
    defaultCheckNote: 'Yeni sunucuların sonuçları gizli yönergeler için izlenir (yalnızca izleme).',
  },
  audit: {
    requestColumn: 'İstek',
    requestId: 'İstek kimliği',
    gate: 'İstenen yetki düzeyi',
    peerAddress: 'Bağlantı adresi',
    peerHint: 'Bağlantının geldiği adres. Yukarıdaki iletilen adres istemci tarafından belirlenebilir.',
  },
  hub: {
    internalNeedsWrite: 'Dahili örnek eklemek için MCP (ve ilgili modül) yazma erişimi gerekir.',
  },
  publicPath: {
    hint: 'Rastgele, tahmin edilemez bir yol için boş bırakın. Kendi yolunuzu belirlerseniz kalıcı bir genel adres elde edersiniz: benzersiz olmalı ve en az 12 karakter içermelidir (harf, rakam, tire). Genel bir uç noktayı adresi bilen herkes çağırabilir; uzun ve tahmin edilemez bir yol seçin.',
  },
  sandboxShared: {
    title: 'Her çağıran için tek süreç',
    text: 'Kalıcı bir sandbox içinde barındırılan sunucu tek bir süreçtir. Dosyaları, ortamı ve durumu sunucuyu çağıran herkesle paylaşılır; aynı verileri görmemesi gereken kişiler için ayrı sunucular gerekir.',
  },
  logs: {
    personalWithheld:
      'Bu çağrı başka bir kişinin bağlantısıyla yapıldı. İçeriğini yalnızca o kişi ve MCP yöneticileri görebilir.',
  },
};
