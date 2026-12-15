/**
 * The `costCentres` namespace (Turkish). Keep the same keys and {placeholders} as costCentres.en.ts.
 */

export const costCentresTr = {
  eyebrow: 'Yönet · Maliyet',
  title: 'Masraf merkezleri',
  subtitle: 'Her masraf merkezindeki veya departmandaki kişilerin harcaması',
  groupBy: {
    costCenter: 'Masraf merkezi',
    department: 'Departman',
  },
  totalSpend: 'Toplam harcama',
  scopeNote: 'Model kullanımını ({services}) sayar; model ve ajan görünümleriyle aynı rakamlardır. Kişi şu anki değerine göre yerleştirilir, bu yüzden geçmiş dönemin rakamları kişiyi izler.',
  columns: {
    name: 'Ad',
    people: 'Kişi',
    requests: 'İstek',
    tokens: 'Token',
    cost: 'Maliyet',
    share: 'Pay',
  },
  unassigned: 'Atanmamış',
  unassignedHint: '{field} değeri girilmemiş kişiler',
  noUser: 'Kişiye atfedilmemiş',
  noUserHint: 'Bir kişiye bağlı olmayan harcama (örneğin servis anahtarıyla gelen geçit trafiği)',
  fixPeople: 'Kişiler sayfasında ayarla',
  topPeople: 'En çok harcayanlar',
  namesHidden: 'Kişi adlarını yalnız sahipler, yöneticiler ve IAM okuma yetkisi olanlar görür.',
  unknownPerson: 'Bilinmeyen kişi',
  empty: {
    title: 'Bu aralıkta harcama görülmedi.',
    description: 'Kişiler model kullanıp {field} değeri girildiğinde harcama burada görünür.',
  },
  loadFailed: 'Masraf merkezleri yüklenemedi',
  retry: 'Tekrar dene',
};
