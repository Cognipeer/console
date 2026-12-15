import type { agentMediaEn } from './agentMedia.en';

/** Turkish twin of `agentMedia.en.ts`; the type fails the build on a missing or extra key. */
export const agentMediaTr: typeof agentMediaEn = {
  title: 'Medya',
  description: 'Görseller: ajanın onları üretmek, değiştirmek ve okumak için araç olarak çağırdığı modeller.',
  badgeOn: 'Açık · {on}/{total}',
  loading: 'Modeller yükleniyor…',
  loadFailed: 'Modeller yüklenemedi. Kaydedilen ayarlar olduğu gibi kalır.',
  groups: {
    image: 'Görsel',
  },
  model: {
    label: {
      image: 'Görsel modeli',
      llm: 'Görsel okuyan model',
    },
    placeholder: 'Bir model seçin',
    required: 'Bir model seçin. Ajan model olmadan kaydedilemez.',
    hint: 'Yalnızca Model Hub’ın {category} kategorisindeki modeller listelenir.',
    hintNeeds: 'Yalnızca Model Hub’ın {category} kategorisinde bunu yapabilen modeller listelenir.',
    hintVision: 'Model Hub’daki görsel alabilen dil modelleri listelenir.',
    empty: 'Bu projede {category} modeli yok. Model Hub’dan ekleyin, sonra burada seçin.',
    emptyLink: 'Model Hub',
    unavailable: 'Seçili model artık bunu yapamıyor.',
  },
  categories: {
    image: 'Görsel',
    llm: 'Dil modeli',
  },
  requirements: {
    bucket: 'bucket gerekli',
    uploads: 'dosya yükleme gerekli',
    met: 'karşılandı',
    notMet: 'karşılanmadı',
  },
  warnings: {
    bucket: {
      title: 'Sonuçlar kaydedilmez',
      text: 'Bu ajanın bucket’ı yok: ürettikleri kaydedilemez ve sohbette gösterilemez. Ajan yine de kaydedilebilir; istendiğinde modeli çağırmadan kişiye nedenini söyler.',
      link: 'Bucket seçin',
    },
    uploads: {
      title: 'Okunacak dosya gelmez',
      text: 'Kişiler bu ajana dosya ekleyemiyor, bu yüzden okunacak bir şey yok. “Kişiler dosya ekleyebilsin” ayarını açın.',
      link: 'Files ayarları',
    },
  },
  sizeNote: '{mb} MB’tan büyük sonuç dosyaları kaydedilmez. Bu sınır Files › En büyük dosya ayarından ayrıdır.',
  describeNotNeeded: 'Bu ajanın cevap verebilen tüm modelleri görselleri kendisi görüyor; buna gerek yok. Yalnızca görsel göremeyen bir modelle kullanılır.',
  modelCannot: 'Seçili model bunu yapamıyor.',
  pickModelFirst: 'Önce bunu yapabilen bir model seçin.',
  filesNoBucket: {
    title: 'Medya sonuçları kaydedilmez',
    text: 'Ajan yine de kaydedilebilir. Bucket olmadan Medya’nın ürettiği görseller kaydedilemez ve sohbette gösterilemez; ajan kişiye nedenini söyler.',
  },
  kinds: {
    image: {
      generate: {
        title: 'Üret',
        description: 'Ajan bir açıklamadan görsel üretebilir. Görseller ajanın dosyalarına kaydedilir ve cevapla birlikte verilir.',
      },
      edit: {
        title: 'Düzenle',
        description: 'Ajan eklenen ya da ürettiği bir görseli açıklamaya göre değiştirebilir; örneğin arka planı kaldırabilir.',
        settings: {
          mask: { label: 'Ajan değişecek alanı işaretleyebilsin', description: 'Görselle birlikte bir maske gönderilir; yalnızca o kısım yeniden çizilir.' },
        },
      },
      describe: {
        title: 'Anlat',
        description: 'Cevap veren model görsel göremese de ajan görselleri okuyabilir: görebilen bir model görseli onun için anlatır.',
      },
    },
  },
};
