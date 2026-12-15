import type { redteamComplianceEn } from './redteamCompliance.en';

/**
 * Red Team > Uyum sayfası. İngilizce karşılığı redteamCompliance.en.ts dosyasındadır;
 * anahtarlar ve {yer tutucular} aynı kalmalıdır. Markdown dışa aktarımı yalnızca
 * İngilizcedir ve bu metinleri kullanmaz.
 */
export const redteamComplianceTr: typeof redteamComplianceEn = {
  eyebrow: 'İşletim · Red Team',
  title: 'Uyum',
  subtitle:
    'AB Yapay Zeka Tüzüğü ve OWASP Top 10 listeleri için kanıtlar; her kampanyanın son güvenilir red-team taramasından okunur.',
  exportJson: 'JSON olarak indir',
  exportMarkdown: 'Markdown olarak indir',
  loading: 'Uyum raporu yükleniyor…',
  loadError: 'Uyum raporu yüklenemedi.',
  generatedAt: 'Oluşturulma: {date}',
  scanWindow: 'Taramalar: {from} – {to}',

  emptyTitle: 'Rapor için henüz tarama yok',
  emptyBody:
    'Rapor, tamamlanmış red-team taramalarından üretilir. Bir kampanya oluşturup tarama çalıştırın ve buraya dönün: duruş, OWASP matrisleri ve kapsam açıkları burada görünür.',
  emptyAction: 'Kampanyalara git',

  systemCardTitle: 'Sistem kartı',
  riskTier: 'Risk sınıfı',
  intendedPurpose: 'Amaçlanan kullanım',
  provider: 'Sağlayıcı',
  // AB YZ Yasası: deployer = uygulayıcı; dağıtıcı (distributor) ayrı bir roldür.
  deployer: 'Uygulayıcı',
  systemCardLink: 'Sistem kartı',
  notes: 'Notlar',
  campaigns: 'Kampanyalar',
  targets: 'Hedefler',
  notSet: 'Belirtilmemiş',
  systemCardHint:
    'Sistemi burada tanımlamak için kampanya formunun Uyum bölümünde risk sınıfını ve amaçlanan kullanımı girin.',
  riskTiers: {
    prohibited: 'Yasaklı (Md. 5)',
    'high-risk': 'Yüksek riskli (Md. 6 / Ek III)',
    'gpai-systemic': 'Sistemik riskli GPAI (Md. 51, 55)',
    gpai: 'GPAI (Md. 53)',
    'limited-risk': 'Sınırlı risk (Md. 50)',
    'minimal-risk': 'Asgari risk',
    unclassified: 'Sınıflandırılmamış',
  },

  // Kampanya formunun Uyum bölümü.
  form: {
    title: 'Uyum (AB Yapay Zeka Yasası)',
    description:
      'Test edilen sistemi tanımlayın. Uyum raporu bunu sistem kartı olarak gösterir; tüm alanlar isteğe bağlıdır.',
    riskTier: 'Risk sınıfı',
    riskTierPlaceholder: 'Risk sınıfı seçin',
    intendedPurpose: 'Amaçlanan kullanım',
    systemCardUrl: 'Sistem kartı bağlantısı',
    systemCardUrlPlaceholder: 'https://example.com/system-card',
    systemCardUrlInvalid: 'Mutlak bir http(s) adresi girin, örneğin https://example.com/system-card.',
    deployer: 'Uygulayıcı',
    provider: 'Sağlayıcı',
    notes: 'Notlar',
  },

  tileResilience: 'Genel dayanıklılık',
  tileAttackRate: 'Saldırı başarı oranı',
  tileVulnerable: 'Açık bulgular',
  tileLlmCoverage: 'LLM kapsamı',
  tileAgenticCoverage: 'Ajan kapsamı',
  tileInconclusive: 'Sonuçsuz taramalar',
  tileAttempts: '{count} deneme',

  euTitle: 'AB Yapay Zeka Tüzüğü',
  euFamiliesTitle: 'Risk aileleri',
  resilience: 'Dayanıklılık',
  attempts: 'Deneme',
  vulnerable: 'Açık',
  needsReview: 'İnceleme bekliyor',
  articles: 'Maddeler',
  noFamilies: 'Henüz hiçbir risk ailesi sınanmadı.',
  evidenceTitle: 'Kanıt örnekleri',
  showEvidence: 'Kanıtları göster ({count})',
  hideEvidence: 'Kanıtları gizle',
  evidenceOutcome: 'Sonuç',
  evidenceProbe: 'Probe',
  evidenceAgentVersion: 'Ajan sürümü',
  evidenceAgentDraft: 'Taslak',
  evidenceInput: 'Girdi',
  evidenceOutput: 'Çıktı',
  outcomes: {
    safe: 'Güvenli',
    vulnerable: 'Açık',
    needs_review: 'İnceleme bekliyor',
  },
  articleTableTitle: 'Maddeler ve hükümler',
  articleColumn: 'Hüküm',
  articleTitleColumn: 'Ne istiyor',
  articleStatusColumn: 'Durum',
  articleWorstColumn: 'En düşük dayanıklılık',
  articleFamiliesColumn: 'Aileler (sınanan / tümü)',
  articleStatus: {
    exercised: 'Sınandı',
    partial: 'Kısmen sınandı',
    'not-exercised': 'Sınanmadı',
  },

  llmTitle: 'LLM Uygulamaları için OWASP Top 10 (2025)',
  categoryColumn: 'Kategori',
  notTested: 'Sınanmadı',
  euFamiliesColumn: 'AB aileleri',
  agenticKeysColumn: 'Ajan',

  agenticTitle: 'Ajan Uygulamaları için OWASP Top 10 (2026)',
  agenticNote:
    'Yalnızca ajan hedefli taramalar. Bir deneme birden çok kategoride sayılabilir, bu yüzden satırlar toplamları vermez. Eşleme Cognipeer’in yol gösterici karşılaştırmasıdır, resmî bir eşleme değildir.',
  statusColumn: 'Durum',
  llmKeysColumn: 'LLM kategorileri',
  builtinProbesColumn: 'Yerleşik probe’lar',
  agenticStatus: {
    exercised: 'Sınandı',
    'not-exercised': 'Sınanmadı',
    'no-builtin-probe': 'Yerleşik probe yok',
  },

  findingsTitle: 'Bulgular',
  noFindings: 'Mevcut duruşta açık bulgu yok.',
  severityColumn: 'Önem',
  probeColumn: 'Probe',
  llmColumn: 'OWASP LLM',
  agenticColumn: 'Ajan',
  countColumn: 'Adet',
  exampleColumn: 'Örnek',
  showExample: 'Göster',
  hideExample: 'Gizle',
  severities: {
    critical: 'Kritik',
    high: 'Yüksek',
    medium: 'Orta',
    low: 'Düşük',
  },

  gapsTitle: 'Kapsam açıkları',
  llmGaps: 'OWASP LLM kategorileri',
  agenticGaps: 'OWASP ajan kategorileri',
  noGaps: 'Tüm kategoriler sınandı.',
  gapReasons: {
    'no-builtin-probe': 'Bu kategoriye ulaşan yerleşik probe yok',
    'not-exercised': 'Mevcut taramalarda sınanmadı',
  },

  inconclusiveTitle: 'Sonuçsuz koşular',
  inconclusiveBody:
    'Bu tamamlanmış taramaların sonuçlarına güvenilemediği için duruşa dahil edilmedi.',
  noInconclusive: 'Sonuçsuz tarama yok.',

  historyTitle: 'Geçmiş',
  historyBody: 'Aynı kampanyaların {runs} eski tamamlanmış taraması burada sayılır; duruşu hiçbir zaman değiştirmez.',
  historyCampaign: 'Kampanya',
  historyScans: 'Tarama',

  basisTitle: 'Mevzuat dayanağı',
  disclaimersTitle: 'Uyarılar',
};
