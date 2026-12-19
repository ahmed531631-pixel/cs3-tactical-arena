# CS3 — Tactical Arena FPS (Node.js + WebSocket Online)

CS3 Tactical Arena FPS'in mevcut tüm özellikleri (ana menü, silah marketi, envanter, 500 başlangıç kredisi, puan/rütbe sistemi, görevler, günlük ödüller, profil, düşük/orta/yüksek grafik ayarları, mobil kontroller, 360° kamera ve çevrimdışı bot modu) korunmuş; Firebase yerine **Node.js + WebSocket (`ws`)** tabanlı gerçek zamanlı çok oyunculu sistem eklenmiştir.

## Dosyalar

* `index.html` — Oyun istemcisi (tarayıcıda çalışır)

* `server.js` — Gerçek zamanlı Node.js + WebSocket oyun sunucusu

* `package.json` — Bağımlılıklar (`ws`) ve çalıştırma betiği

* `README.md` — Kurulum ve kullanım rehberi

## Kurulum ve Çalıştırma

Proje klasöründe terminal açıp sırayla şu komutları çalıştırın:

```
npm install
npm start

```

Sunucu varsayılan olarak `3000` portunda başlar:

* Bilgisayardan giriş: `http://localhost:3000`

* Aynı Wi-Fi ağındaki telefondan giriş: `http://<BILGISAYAR-IP-ADRESI>:3000`

* Sunucu sağlık kontrolü: `http://localhost:3000/health`

Farklı bir port kullanmak için:

```
PORT=8080 npm start

```

> Not: Oyun doğrudan `server.js` üzerinden açıldığında WebSocket adresini (`ws://` veya `wss://`) otomatik algılar. Oyunu ayrı bir sunucuda barındırıyorsanız **Ayarlar → WebSocket Sunucu URL** alanına kendi adresinizi girebilirsiniz.

## Online Oda ve Maç Kuralları

* **Oda Oluşturma:** `OYNA → ODA OLUŞTUR` ile sunucu üzerinde benzersiz 6 karakterli bir oda kodu üretilir.

* **Odaya Katılma:** Arkadaşınız 6 karakterli oda kodunu girerek veya aktif odalar listesinden `Katıl` butonuna basarak odaya girer.

* **Kapasite ve Takım Seçimi:** Her oda en fazla **10 oyuncu** alır (**CT** en fazla 5, **TERÖRİST** en fazla 5). Dolu takıma giriş sunucu tarafından engellenir. Maç başlamadan takım değiştirilebilir.

* **Bekleme Odası:** Odaya girildiğinde maç hemen başlamaz. Oyuncuların adı, takımı ve hazır durumu anlık görünür. `HAZIR` ve `HAZIR DEĞİL` butonları vardır.

* **Otomatik Başlatma:** Oda **10/10** oyuncuya ulaşıp **herkes HAZIR** olduğunda 3 saniyelik geri sayım başlar ve maç otomatik açılır. Bir oyuncu ayrılır veya hazır durumunu kaldırırsa geri sayım iptal edilir.

* **Oda Sahibi Yetkileri:** Sadece oda sahibi bekleme odasında oyuncu çıkarabilir ve geri sayımı veya aktif maçı iptal edip oyuncuları lobiye döndürebilir.

## Güvenlik ve Performans

* Oda kodları sunucuda çakışma kontrollü (`crypto.randomInt`) üretilir.

* Takım limitleri (5v5), oda kapasitesi (10), host yetkisi, silah atış hızı, duvar arkası görüş hattı (LOS), hasar, skor ve öldürme/maç ödülleri sunucu tarafında doğrulanır.

* İstemciden gönderilen sahte skor, kredi veya can değerleri sunucu tarafından kabul edilmez.

* Hareket verileri optimize edilmiş aralıklarla (düşük/orta/yüksek kaliteye göre 100ms / 80ms / 65ms) ve yalnızca değişim olduğunda gönderilir; sunucu anlık durumları \~15 Hz hızında yayınlar.

* Bağlantısı kopan oyuncular otomatik olarak odadan çıkarılır ve boş yer açılır.

## İnternet Üzerinde Yayınlama (Opsiyonel)

Render, Railway, Fly.io veya kendi VPS'inizde `npm install` ve `npm start` komutlarını kullanarak yayınlayabilirsiniz. HTTPS alan adlarında oyun otomatik olarak güvenli `wss://` bağlantısını kullanır.