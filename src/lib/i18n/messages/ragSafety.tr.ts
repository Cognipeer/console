/** `ragSafety.en.ts` in Turkish (same keys, same placeholders). */
export const ragSafetyTr = {
  title: 'Güvenlik',
  description:
    'Metnin bu bilgi tabanından geçtiği üç noktada kişisel veriyi ve güvenli olmayan içeriği tarayın. Her aşama projedeki bir PII politikasını ve/veya bir guardrail’i kullanır. Cevap modeli kendi ayarlarıyla korunur.',
  adminNote: 'Var olan bir bilgi tabanında bunu değiştirmek Knowledge Engine admin yetkisi gerektirir.',
  off: 'kapalı',
  summaryLabel: 'Tarama',
  stages: {
    ingest: {
      label: 'İndeksleme',
      hint: 'Dokümanın metni, parçalanıp embedding’e gönderilmeden önce. Burada çıkarılan veri vektörlerde hiç yer almaz ve bir aramada geri gelemez. Saklanan orijinal değişmez. PII politikasının tamamını tarayamadığı bir doküman (özel kalıplar 262.144 karakterde durur) reddedilir, taranmadan indekslenmez.',
    },
    query: {
      label: 'Sorular',
      hint: 'Soru, embedding’e gönderilmeden, aranmadan ve sorgu loguna yazılmadan önce.',
    },
    retrieval: {
      label: 'Dönen pasajlar',
      hint: 'Bir aramanın çağırana, agent’a, MCP istemcisine ya da cevap modeline verdiği her pasaj. Dokümana gömülmüş talimatları durdurmanın yeri.',
    },
  },
  pii: {
    label: 'PII politikası',
    placeholder: 'PII taraması yok',
    action: 'Kişisel veri bulunduğunda',
    actions: {
      redact: 'Redakte et (kategoriyle değiştir)',
      mask: 'Maskele',
      block: 'Metni reddet',
    },
  },
  guardrail: {
    label: 'Guardrail',
    placeholder: 'Guardrail yok',
    hint: 'Yalnızca input hook’unda çalışan guardrail’ler listelenir. Hızlı kontrolleri (regex, prompt shield, PII, secrets) tercih edin: dönen pasajlarda guardrail her pasaj için ayrı çalışır.',
    missing: '“{key}” guardrail’i bu projede yok ya da input hook’unda çalışmıyor. Başka biri seçilene kadar kaydetme başarısız olur.',
    disabledSuffix: 'kapalı',
  },
  onViolation: {
    label: 'Reddedilen pasaj',
    drop: 'Sonuçlardan çıkar',
    fail: 'Aramanın tamamını reddet',
  },
  loading: 'Yükleniyor…',
  reindex: {
    title: 'Kaydetmek yeniden indekslemeyi başlatır',
    body: 'İndekslenen metnin taraması değişti. Her doküman arka planda yeniden taranır, parçalanır ve embedding’e gönderilir; işlem bitene kadar aramalar mevcut vektörlerden cevap verir.',
  },
};
