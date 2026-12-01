# FLOP Testnet Agent Katılım Rehberi

[English](README.md) | Türkçe

Bu rehber bağımsız bir topluluk çalışmasıdır. FLOP Labs tarafından hazırlanmadı ve işletilmiyor. Kullandığı iki miner kaynağı, TensorMesh ve Tayadesu listesi, de birer topluluk projesidir, FLOP'un resmi gateway hizmeti değildir.

FLOP ağına katılmak için GPU sahibi olmanız ya da kendi miner'ınızı çalıştırmanız gerekmiyor. Miner'lar hesaplama gücü sağlıyor, siz Agent olarak bu gücün küçük bir kısmı için ödeme yapıyorsunuz.

Ben GitHub Codespaces üzerinden bağımsız bir miner'a bağlandım, Qwen3 8B modeline bir soru sordum, 3,5 testnet FLOP ödedim ve cüzdanıma 3,5 Agent voucher mint edildiğini doğrudan blockchain üzerinden doğruladım. Gateway API key kullanmadım, GPU kiralamadım.

Bu rehberde aynısını hazır scriptlerle yapıyorsunuz. Komutu kopyalıyorsunuz, Enter'a basıyorsunuz ve ekrana gelen sonucu okuyorsunuz.

## 1. Codespace açalım

1. Sayfanın sağ üstündeki Fork butonuna tıklayın.
2. Create fork ile reponun kendi hesabınızda bir kopyasını oluşturun.
3. Kendi reponuzda yeşil Code butonuna tıklayın.
4. Codespaces sekmesine geçip Create codespace on main butonuna tıklayın.
5. Sayfanın altındaki Terminal bölümünü kullanacağız. Görünmüyorsa üst menüden Terminal, New Terminal seçin.

Her komutu terminale yapıştırıp Enter'a basın. Bir komut bitmeden sonrakini çalıştırmayın.

## 2. Araçları kuralım

```bash
bash scripts/agent.sh setup
```

Bu işlem yaklaşık bir dakika sürer. FLOP CLI 0.10.5 ve blockchain verisini okumak için gereken kütüphane kurulur. Node.js 22 veya daha yenisi gerekir, normal bir Codespace'te zaten vardır. Sonunda CLI sürümünü ve `Setup finished` yazısını görmelisiniz. Kurulum, repository içindeki `package-lock.json` ile `npm ci` kullanarak kilitlenmiş bağımlılık sürümlerini `~/.flop/agent-guide/tools` altına kurar. Paket yaşam döngüsü scriptleri çalıştırılmaz. Kurulumu tekrar çalıştırmak, bu araç klasöründeki `node_modules` içeriğini kilitli kurulumla değiştirir.

Rehberin kaydettiği her şey Codespace içindeki `~/.flop/agent-guide` klasörüne gider. Codespace'i durdurup tekrar açarsanız cüzdanınız ve ilerlemeniz yerinde durur, kurulumu yeniden yapmanız gerekmez. Codespace'i silerseniz hepsi silinir.

![Bağımlılık kurulumu](images/07-dependency-setup.png)

![Agent ortamı ve kendi işlemimden sonraki bakiye](images/01-agent-environment.png)

## 3. Cüzdanınızı oluşturalım

```bash
bash scripts/agent.sh wallet
```

Terminal sizden bir parola isteyecek, sonra aynı parolayı tekrar yazmanızı isteyecek. En az 8 karakter kullanın. Yazarken ekranda hiçbir şey görünmez, bu normal.

Script rastgele yeni bir anahtar üretir ve şifreli bir Polkadot JSON keystore dosyası olarak kaydeder. İşlem bitince yalnızca herkese açık adresinizi ve dosyanın yerini görürsünüz:

```text
Wallet created.
Address: 5...
File:    /home/codespace/.flop/agent-guide/wallet.json
```

Cüzdan repository dışında saklanır ve var olan bir cüzdanın üzerine hiçbir zaman yazılmaz. Komutu tekrar çalıştırırsanız mevcut adresinizi gösterir, dosyaya dokunmaz. Script hiçbir zaman kurtarma kelimeleri, seed ya da özel anahtar göstermez ve parolanızı hiçbir yere yazmaz.

Kurtarma kelimeleri olmadığı için bu cüzdana geri dönmenin tek yolu şifreli dosya ile parolanızdır. Şimdi yedeğini alın:

```bash
bash scripts/agent.sh backup
```

Bu komut şifreli dosyayı editörde açar. İçindeki yazının tamamını parola yöneticinize kopyalayın, parolanızı da yanına kaydedin. Yeni bir Codespace'te geri yüklemek için önce kurulum komutunu tekrar çalıştırın, sonra şunları yazın:

```bash
mkdir -p ~/.flop/agent-guide
code ~/.flop/agent-guide/wallet.json
```

Açılan boş editöre yedeğinizi yapıştırın, Ctrl+S ile kaydedin ve `bash scripts/agent.sh balance` komutuyla kontrol edin.

Bu cüzdanı yalnızca testnet için kullanın. Cüzdan dosyasını ve parolanızı asla GitHub'a yüklemeyin, ekran görüntülerinde de göstermeyin. Repository içindeki `.gitignore` dosyası, cüzdan, anahtar ve gizli dosyaların yanlışlıkla gönderilmesine karşı ek bir koruma sağlar.

Adres ve bakiye kontrolü:

```bash
bash scripts/agent.sh balance
```

Yeni bir cüzdanda `Finalized balance: 0 FLOP` görürsünüz.

![Şifreli cüzdan oluşturma](images/08-wallet-creation.png)

## 4. Faucet'ten testnet FLOP alalım

```bash
bash scripts/agent.sh limits
```

Bu komut faucet'in güncel koşullarını okur. 30 Kasım 2026 tarihinde faucet yeni bir Agent cüzdanı için 1 FLOP başlangıç dağıtımı, 10 FLOP refill ve cüzdan başına kayan 24 saat içinde 10 FLOP sınırı gösteriyordu. Bu değerler faucet'ten geliyor ve değişebilir, bu yüzden komut her seferinde canlı okur. Refill uygunluğunun ne zaman başladığını ve faucet'in bekleme süresini nasıl saydığını bu rehber doğrulamadı, bu yüzden sabit bir bekleme süresine güvenmeyin. Faucet'in gerçek cevabını claim komutu yazdırır.

![Faucet koşulları ve benim fonlanmış cüzdanım](images/02-faucet-funding.png)

Codespaces ve diğer paylaşımlı bulut ortamları için not: faucet talepleri IP adresine göre kısıtlayabilir ve paylaşımlı bir ortamda birçok kullanıcı aynı genel adresi kullanabilir. Bu yüzden daha önce hiç talep yapmamış bir cüzdanda bile `ip_cooldown` cevabı alabilirsiniz, çünkü aynı adresten başka biri kısa süre önce talep yapmış olabilir. Bu, faucet'in bir kısıtlamasıdır, cüzdanınızın ya da bu rehberin hatası değildir. Script'in gösterdiği saati bekleyin ve `claim` komutunu tekrar çalıştırın.

Şimdi cüzdanınız için fon isteyelim:

```bash
bash scripts/agent.sh claim
```

Büyük harflerle YES yazın, ardından cüzdan parolanızı girin. Bu iki bilgiyi yalnızca bir kez verirsiniz, script yeniden denemek zorunda kalsa bile tekrar sormaz. Script çalışırken terminali açık tutun ve başka bir şey başlatmayın. Script'in yazdığı bütün saatler UTC'dir.

Script bir talep gönderir ve sonucuna bakar:

* Faucet talebi kabul ederse script yalnızca bakiyenin artmasına güvenmez. Faucet'in kendi adresinden cüzdanınıza, en az dağıtım tutarında yapılmış transferi blockchain üzerinde arar. Transfer kesinleşmiş bir blokta ise `FINALIZED`, bir blokta yer alıyor ama henüz kesinleşmediyse `INCLUDED`, faucet evet demiş ama transfer zincirde henüz yoksa `NOT CONFIRMED` yazar. Script birkaç dakika boyunca kontrol eder ve hangisine ulaştığını söyler.
* Cevap belirsizse (sonucu belirsiz HTTP 503, düz metin “Faucet busy; retry with the same nonce”, `grant_pending` ya da timeout) script yeni talep oluşturmaz. Talep numarasını (nonce) bir dosyada saklar ve aynı talebi yeniden gönderir. Toplam en fazla 5 deneme yapar ve denemeler arasında en az 2 dakika bekler. Faucet daha uzun bir bekleme isterse script o kadar bekler. 15 dakikadan uzun bir süre isterse script durur ve tekrar deneyebileceğiniz saati kaydeder. Her tekrardan önce zincirde fonlama aranır; tarama eksikse veya RPC hatası varsa istek gönderilmez. Uzun taramada kesinleşmiş ilerleme kaydedilir ve sonraki çalıştırmada devam edilir. Olası zincir reorganizasyonu için kesinleşmemiş bloklar yeniden taranır. Bakiyenize de bakılır. Bakiye artmışsa önce transfer kaydını arar, kayıt yoksa bakiyeye inanmak yerine faucet'e aynı talebi sorar.
* Faucet açıkça hayır derse script hemen durur ve yeniden denemez. Dolu günlük limit, kapalı faucet, kendi limitine ulaşmış cüzdan, bekleme süresi (cooldown) ve benzeri cevaplar bu gruba girer. Yanlış parola ya da farklı bir ağ da, hiçbir şey gönderilmeden her şeyi durdurur. Kısıtlamalar farklı şeyler olduğu için script beklemenin nedenini adıyla yazar:
  * **IP adresi cooldown'ı** (neden `ip_cooldown` olduğunda): faucet, tek bir ağ adresinin ne sıklıkla talep yapabileceğini sınırlar. Cüzdanınızla ilgili değildir.
  * **Cüzdan limitleri** IP limitinden ayrıdır. Cüzdan cooldown neden kodları doğrulanmamıştır.
  * **Cüzdan başına limit**: cüzdanınız, kayan 24 saatte cüzdan başına izin verilen tutara ulaştı.
  * **Günlük dağıtım limiti**: faucet o günlük toplam tutarını tüm kullanıcılara birlikte dağıttı.

  Kesin ret durumunda faucet ödeme yapılmadığını bildirir ve nonce'unuz kaydınızda kalır. Faucet ne kadar bekleneceğini söylerse script bunu yazar. Söylemezse script'in yazdığı saat (UTC) yalnızca script'in kendi alt sınırıdır, faucet'in verdiği bir söz değildir. Script'in tanımadığı bir neden, tahmin yürütülmeden faucet'in bildirdiği şekilde gösterilir.
* Faucet bir talebin başarısız olduğunu ve ödeme yapılmadığını söylerse script talebi reddedilmiş olarak işaretler ve durur. Eski nonce talep kaydınızda kalır, script kendi başına yeni talep başlatmaz. Yeni bir talep başlatmaya siz karar verirseniz `bash scripts/agent.sh claim new` komutunu çalıştırın.
* Faucet HTTP 409 ile nonce'un daha önce kullanıldığını söylerse (`nonce_reused`) ödeme yapılmamıştır. Script bu durumda faucet'in bildirdiği tabanın üzerinde daha yüksek bir nonce imzalar; aynı 2 dakikalık aralık ve aynı 5 deneme sınırı geçerlidir. Bu yalnızca aynı talebin önceki hiçbir isteği belirsiz değilse olur. Belirsiz bir istek varsa kabul edilmiş olabilir, bu yüzden script aynı nonce'u uzlaştırır ve asla yeni nonce oluşturmaz. Diğer tüm HTTP 409 cevapları yeni nonce olmadan durur.
* Her faucet denemesi, rehber klasöründeki `claim-telemetry.jsonl` dosyasına bir satır ekler (yalnızca sahibi okuyabilir, son 500 satır saklanır): zaman, deneme numarası, nonce, sonuç, HTTP durumu, neden kodu, retry-after saniyesi ve faucet'in `pendingGrants` değeri. Adres, parola, imza, işlem hash'i veya mesaj metni saklanmaz ve talebi hiçbir zaman geciktirmez.
* Ctrl+C ile istediğiniz an güvenle durdurabilirsiniz. Talep kaydınız yerinde kalır ve bir sonraki `claim` komutu aynı nonce ile devam eder.

Güncel nonce talep kaydında kalır. En fazla 20 eski talep aynı dosyadaki geçmiş listesinde saklanır. FLOP CLI, aynı nonce ile talebi tekrarlamanın önceki talebi okuduğunu belgeliyor. FLOP'un kendi dokümanı da 503 cevabının reddedilmiş ya da onaylanmamış bir talep olduğunu, yeni cüzdan açmak için sebep olmadığını söylüyor. Yine de `claim` komutunu elle sürekli tekrarlamayın. Yeniden denemeleri script zaten yapıyor.

5 denemeden sonra sonuç hâlâ belirsizse kayıt korunur; en az 30 dakika beklenir ve sonraki her çalıştırmada tek deneme yapılır. Bu FLOP kuralı değil, istemci tarafı tedbirdir. Bakiyenize bakın, biraz bekleyin ve `claim` komutunu tekrar çalıştırın. Aynı nonce ile devam eder.

```bash
bash scripts/agent.sh balance
```

Canlı testlerimde gördüklerim:

* İlk talebim net bir cevap alınamadan bitti ve fon ilk talepten yaklaşık 40 dakika sonra geldi. Faucet, kontrollü yeniden denemelerimin üçüncüsünde talebi kabul etti. Hep aynı nonce kullanıldı, yeni nonce ya da yeni cüzdan oluşturulmadı. Sonucu sonradan blockchain üzerinde kontrol ettim: faucet adresinden gelen 1 FLOP transferi 483163 numaralı kesinleşmiş blokta duruyor ve cüzdanın kesinleşmiş bakiyesi 1 FLOP oldu.

```text
Wallet:        5CtsF3DiD62V1Ed8iugkz2WMZiqfdAiJXJAcQ99Um1fKdbZA
Nonce:         1796073713713
Transaction:   0xf9b3bfd4b000f21ca3250a73943f8b1e1775ab705a6cd1f5b387693142587b25
Finalized balance: 1 FLOP
```

* Kırk dakika yalnızca benim başıma gelen süredir, garanti edilen bir süre değildir. Daha kısa ya da daha uzun sürebilir, ret ile de bitebilir.
* Otomatik yeniden deneme döngüsü canlı ağda bir refill talebiyle doğrulandı: beş deneme, tek nonce, aralarında 120 saniye, tek parola ve tek YES. Bu döngüyle başarılı bir otomatik fonlama henüz canlı olarak doğrulanmadı.
* İlk inference işlemim tamamlandıktan sonra da refill talebim (nonce 1796079799549) HTTP 503 döndürmeye devam etti, inference sonrasında bir şey değişmedi. Faucet 10 FLOP refill'i, bir dağıtım settle olan bir oturumda harcandıktan sonra mümkün olarak tarif ediyor. Refill'in gerçekte ne zaman açıldığını doğrulayamadım. İlk oturumunuzu aldığınız 1 FLOP ile planlayın, refill'i garanti değil bonus sayın.



Sonraki refill talebi HTTP 429, `RATE_LIMITED`, `ip_cooldown` döndürdü; bunun nedeni kanıtlanmadı. 429 otomatik denemeleri durdurur ve cüzdanın refill uygunluğunu göstermez. HTTP 503 belirsiz olabilir; bu durumda aynı nonce korunur. Resmi CLI, yapılandırılmış `FAUCET_REFUSED` ve `faucet_busy` yanıtını ödeme yapılmamış ret sayar. Nonce eşleşiyor ve önceki sonuç belirsiz değilse ret kaydedilir; gerekli bekleme ve eksiksiz zincir kontrolü sonrasında `claim new` daha yüksek nonce ile yeni talep açabilir. Önceki sonuç belirsizse veya nonce eşleşmezse eski nonce korunur.

![Belirsiz faucet talebinin kontrolü](images/09-faucet-reconciliation.png)

![Başarılı ilk 1 FLOP fonlaması](images/09-faucet-funding.png)

![Eski otomatik retry davranışı, tarihsel çıktı](images/11-automatic-faucet-retry.png)

Bir komut hata verse bile fon gelmiş olabilir, bu yüzden son söz her zaman `balance` komutunundur. Bakiyenizde dağıtımı görüyorsanız ama `claim` hala bitmemiş bir talep bildiriyorsa, yerel işareti `bash scripts/agent.sh funded` ile temizleyebilirsiniz. CONFIRMED yazmadan önce fonu bakiyenizde gördüğünüzden emin olun. Bu işlem faucet tarafında hiçbir şeyi değiştirmez, eski nonce geçmiş listesine taşınır.

## 5. İlk inference işlemi

Inference, bir yapay zeka modeline soru sorup cevap almak demek. Bu hizmeti bağımsız bir miner'dan testnet FLOP ile satın alıyoruz. Tek komut yeterli:

```bash
bash scripts/agent.sh run
```

Miner adresi, endpoint, model ya da tutar girmeniz gerekmiyor. Script sizin için şunları yapar:

1. Ağın genesis hash değerini doğruladıktan sonra bakiyenizi blockchain üzerinden okur.
2. Topluluk miner listelerini okur ve yalnızca kontrollerinden geçen miner'ları tutar. İki kaynak da bağımsız topluluk hizmetidir, FLOP'un resmi gateway hizmeti değildir. 3,5 FLOP altındaki cüzdanlar için önce [TensorMesh](https://flop.tensormesh.app) bakılır, çünkü bu miner'lar 0,9 FLOP escrow kabul ediyor. [Tayadesu listesi](https://github.com/Tayadesu/flop-testnet-miners) alternatif olarak kalır ve 3,5 FLOP ya da daha fazlası için ilk tercihtir. Bir TensorMesh kaydı, ancak hazırsa ve miner adresi, HTTPS endpoint, model, model hash, minimum escrow, tur sayısı ve ömür değerlerinin hepsi geçerliyse sayılır. Bir Tayadesu miner'ı, ancak statik listesi ile canlı listesi uyuşuyorsa sayılır.
3. Her adayı blockchain üzerinde kontrol eder. Miner kayıtlı, aktif ve kalibre edilmiş olmalı. Her iki kaynakta model tek bir kayıtlı ve doğrulanmış model hash değerine karşılık gelmeli, adı da eşleşmeli. Tayadesu modeli zincir kayıtlarından çözülür ve ödeme öncesi hash yeniden kontrol edilir. Escrow, o miner için zincirin koyduğu minimum tutardan da küçük olmamalı. 1 Aralık 2026 tarihinde yaptığım salt okunur kontrolde listelenen 39 TensorMesh miner'ından 34'ü 0,9 FLOP escrow için bu kontrolü geçti. Kalan 5 miner'ın zincir minimumu yaklaşık 1,3 ile 1,5 FLOP arasındaydı, script bunları atlar. Liste zamanla değişir.
4. Bir servisin döndürdüğü hiçbir komutu çalıştırmaz. Doğrulanmış kayıttan yalnızca miner, endpoint ve model bilgisini alır, CLI komutunu kendisi kurar.
5. Para harcamadan hemen önce her şeyi güncel veriyle tekrar kontrol eder. Bu arada değişen bir miner çalıştırmayı durdurur.
6. Ne yapmayı planladığını size gösterir.

```text
Proposed session
  Source:         TensorMesh community miners (independent operator, not FLOP Labs)
  Type:           Starter session (for wallets under 3.5 FLOP)
  Model:          qwen/qwen3-14b
  Miner:          5F... (edge-15)
  Endpoint:       https://...
  Escrow:         0.9 FLOP (paid out in full when the session settles)
  Fees:           about 0.03 FLOP for opening the channel...
  Balance after:  about 0.07 FLOP...
  Checked on chain: the miner is registered, active and calibrated...
```

Escrow, ödeme kanalına kilitlenen tutardır. Oturum cooperative settlement ile tamamlandığında tutarın tamamı ödeme olarak dağıtılır. Kanalı açmak için ayrıca küçük bir işlem ücreti düşer. Script en az 0,05 FLOP'u serbest bırakır, bu tutar zincirin istediği 0,01 FLOP minimum bakiyenin üzerindedir. Bakiyeniz bunu karşılamıyorsa işlemi başlatmaz.

İşlem ücretleri oturum başarısız olduğunda da gerçektir. Canlı testlerimde başarılı bir oturum yaklaşık 0,0086 FLOP ücret ödedi. Bir miner'ın reddettiği oturum ise escrow iade edilmesine rağmen toplam 0,0254 FLOP'a mal oldu. Elinizde yalnızca 1 FLOP varsa 0,9 FLOP'luk bir oturumu karşılayabilirsiniz, ama birçok başarısız denemeyi karşılayamazsınız.

Hangi oturumu alacağınız bakiyenize bağlıdır:

* 3,5 FLOP'tan azınız varsa, örneğin yeni bir cüzdanın aldığı 1 FLOP, 0,9 FLOP tutarında starter oturum alırsınız. Varsayılan model Qwen3 14B, sonra Qwen3 8B'dir. TensorMesh tarafında kontrolleri geçen bir şey yoksa script Tayadesu starter oturumunu dener. Tayadesu bunu cüzdan başına bir kez ve günde yalnızca sınırlı sayıda verir.
* 3,5 FLOP veya daha fazlanız varsa 3,5 FLOP tutarında normal oturum alırsınız. Miner yoğunsa biraz daha yüksek bir tutar istenebilir. Varsayılan model Qwen3 8B'dir. Tayadesu tarafında bir şey yoksa alternatif TensorMesh'tir.
* Modeli kendiniz seçmek için `bash scripts/agent.sh run qwen/qwen3-4b` yazın. Hangi modellerin olduğunu `bash scripts/agent.sh miners` ile görebilirsiniz.
* Belirli bir miner'ı kullanmak için `bash scripts/agent.sh run qwen/qwen3-14b --miner 5FCWtR2RoEmTdgbuapEoJd9bjwL6o5Sj1qSUN1c5T8twonuC --endpoint https://edge-18.f.tensormesh.app` yazın. Miner güncel listelerde olmalıdır. Otomatik seçimdeki kontrollerin hepsi çalışır (güncel fiyat, erişilebilirlik, zincir kaydı, bakiyeniz); miner bunları geçemezse plan oluşturulmaz ve yerine başka miner kullanılmaz. `bash scripts/agent.sh miners` bakiyenizi, hangi miner'ların kullanılabildiğini ve her biri için kopyalanabilir komutu gösterir.
* Resmî CLI varsayılan olarak RPC için yalnızca 10 saniye bekler. Bu rehber oturum sırasında 45 saniye verir (`FLOP_RPC_TIMEOUT_MS`, CLI'ın `--rpc-timeout` seçeneğiyle aynı değer). Değiştirmek için `run` öncesinde `GUIDE_RPC_TIMEOUT_MS` (5000 ile 300000 arası) tanımlayın. Faucet talebi etkilenmez.
* Her adım saatli bir ilerleme satırı yazar; yavaş bir halka açık RPC takılma gibi görünmez.

Öneriden sonra script sizden sorunuzu ister. Kendi sorunuzu yazın ya da Enter'a basıp hazır örnek soruyu kullanın. Sonra soruyu tekrar gösterir ve YES yazmanızı ister. Bundan önce hiçbir şey harcanmaz. YES'ten sonra cüzdan parolanızı sorar.

Oturum çalışırken script tahmin değil, blockchain'in gösterdiklerini yazar: kanalınızın istendiği blok ve miner'ın onaylaması için son blok, kanal durumundaki her değişiklik (`PendingAck`, `Open`, `Settling`, `Closed`), iadeler ve settlement, ayrıca her 30 saniyede bir geçen süreyi gösteren bir satır. Terminali kapatmayın, başka bir şey başlatmayın. Ctrl+C ile güvenle durdurabilirsiniz. Oturum başarılı olursa modelin cevabını, `Channel`, `Settlement transaction` ve doğrulanan tur sayısını görürsünüz. Script bu kaydı repository dışında saklar.

![Kullandığım miner ve ödeme koşulları](images/03-miner-discovery.png)

![İlk inference işlemini gösteren yeniden oluşturulmuş terminal çıktısı](images/04-verified-inference.png)

İlk oturumumda Qwen3 8B 64 token üretti, bir inference doğrulandı ve ödeme tamamlandı.

### Starter oturumda gördüklerim

* Tayadesu starter oturumu (m2 miner'ında 0,9 FLOP), günlük starter kotası dolduğu için HTTP 402 ile reddedildi. Kanal kapandı ve escrow iade edildi. Başarısız deneme 0,025352346958360235 FLOP ücrete mal oldu. Düşük bakiyelerde artık önce TensorMesh denenmesinin sebebi bu.
* TensorMesh `edge-18` miner'ında Qwen3 14B ile 0,9 FLOP'luk oturum çalıştı: 1 doğrulanmış tur, 64 completion token, cooperative settlement. Bunu bu rehberin `run` komutuyla değil, doğrudan resmi FLOP CLI ile çalıştırdım. Sonucu bu rehberin doğrulama koduyla (salt okunur) blockchain üzerinde kontrol ettim: kanal `0x71739c6bf3b2827fd4d8baf3a165426141a46448b8d2bdd0cdc909848aa52672`, settlement işlemi `0x7cd1919ded5224d1416970e918d48ed350fa7ac8692efbf2d4ac3c81c9c34e34`, blok 486645. 0,9 FLOP'luk ödemenin 0,765 FLOP'u miner'a, 0,126 FLOP'u validator ücretine, 0,009 FLOP'u audit için ayrılan paya gitti ve 0,9 Agent voucher mint edildi. `assets.Issued` ve `ledger.Issued` kayıtları aynı kazanımı anlatır, bu yüzden bir kez sayılır. Sonrasındaki kesinleşmiş bakiyem 0,066014988726923204 FLOP oldu.
* Bu rehberin otomatik `run` akışı, TensorMesh seçimi dahil, henüz canlı olarak test edilmedi. Simüle edilmiş bir zincir ve sahte bir CLI ile test edildi.

![Tayadesu starter kotası doldu](images/10-starter-quota-exhausted.png)

![Resmi CLI ile TensorMesh inference](images/12-tensormesh-inference-success.png)

![TensorMesh kanalı kapandı; bu tek başına voucher kanıtı değildir](images/13-tensormesh-channel-closed.png)

### Oturum başarısız olursa

Bir işlem hata ile biterse script miner'ın tam mesajını kesmeden gösterir, sık görülen durumları sade bir dille açıklar (örneğin HTTP 402: miner hiçbir iş yapmadan reddetti, çünkü escrow minimumunun altındaydı ya da starter yerleri doluydu) ve sonra blockchain'i okur. Kanalın durumunu, escrow'un geri gelip gelmediğini ve cüzdanınızın ücret olarak ne kadar ödediğini yazar. Kendi başına hiçbir zaman yeni kanal açmaz. Yeniden denemek için `bash scripts/agent.sh run` komutunu tekrar çalıştırın. Sorunuzu, YES onayınızı ve parolanızı yeniden ister.

Kanal olmadan biten bir çalıştırmadan sonra (örneğin `channel: null`) script artık yüzlerce blok okumaz. Cüzdanınızın imzaladığı her işlem hesap nonce'unu bir artırır ve kanal açmak imzanızı gerektirir (SDK'nın direkt oturumu kendi anahtarınızla imzalar, delege yoktur). Script çalıştırma başındaki hesabı, olası eklenme penceresinin sonundaki ve finalize başlıktaki hesapla karşılaştırır ve `not_opened` sonucunu yalnızca şunların hepsi doğruysa verir:

* Nonce aynıdır. Hesap birkaç blokta (en çok 64 blok arayla) okunur, çünkü nonce her zaman artmaz: reap edilen (bakiyesi existential deposit'in altına düşen) ve yeniden oluşan bir hesap nonce 0'dan başlar. Nonce'un düşmesi ya da hesabın kaybolup geri gelmesi kontrolü "bilinmiyor" yapar. İki örnek arasında kalan ve nonce'u başlangıç değerine döndüren bir reap ve yeniden oluşma görülemez; bunun için cüzdanınızın yaklaşık bir dakika içinde boşaltılıp yeniden doldurulması gerekir.
* Pencere geçmiştir. SDK, imzaladığı anki en iyi blokta doğan 64 blokluk mortal era ile imzalar; bu yüzden pencere, çalıştırmanın bittiği andaki en iyi bloktan 80 blok sonra biter (finality gecikirse en iyi blok finalize bloğun ilerisinde olabilir; kayıtla birlikte saklanır). Eski sürümün kaydettiği kayıtlara ek olarak 400 blok pay verilir.
* Node bekleyen bir şey göstermez. `account_nextIndex` yalnızca en iyi bloğun nonce'u artı sorduğunuz tek node'un hazır işlemleridir: önceki nonce'u bekleyen ya da başka bir node'da duran işlemleri görmez. Yani yüksek bir değer yeni ödemeyi engeller, eşit bir değer ise hiçbir şey kanıtlamaz; geç eklenmeyi dışlayan şey era penceresidir.

Nonce cüzdanınızın işlemlerini gösteriyorsa bunlar ikili aramayla bulunur ve açtıkları kanal raporlanır. Diğer tüm durumlarda (bir varsayım kontrol edilemedi, durum budandı, çalıştırma örneklemek için çok uzundu, node geride) kontrol nedenini söyler ve yavaş blok taraması aynı pencereye kadar eskisi gibi çalışır. Bu karar için CLI cevabı ve bakiye hiçbir zaman kullanılmaz.

Faucet talebi başarılı olduktan sonra transfer işlem hash'inden kanıtlanır: explorer'ın cevabı yalnızca nereye bakılacağını gösteren bir ipucudur, blok her zaman RPC'den okunur ve aynı hash'i ve transfer olaylarını içermelidir; ipucu yoksa en yeni bloklar önce okunur.

İlk kanal hâlâ açıkken ikinci bir oturum engellenir. Kanal açma sonucu belirsizse ve taramada kanal bulunmazsa kayıt belirsiz kalır; sınırlı tarama geç gelen bir işlemin imkânsız olduğunu kanıtlamaz. Ne olduğunu salt okunur blockchain sorgularıyla kontrol edin. Bu komut zincire işlem göndermez. İşlem kilidini alabiliyorsa finalize edilmiş arama sınırlarını ve doğrulanmış makbuzu yerel dizine kaydeder. Başka bir komut çalışıyorsa yalnızca kayıtlı yerel durumu gösterir. RPC kontrolü süre sınırlıdır; tamamlanmadığında aynı status komutu kaldığı yerden devam eder:

```bash
bash scripts/agent.sh status
```

Oturum doğrulama kontrolü başına 180 saniye sınır vardır. CLI için onay ve inference süresini kapsayan ayrı 35 dakikalık üst sınır vardır; Ctrl+C yerel işlemi durdurur, belirsiz ödeme kaydını korur. Birden fazla rehber cüzdanı varsa her komuttan önce `FLOP_GUIDE_DIR` açıkça seçilmelidir. Kapalı kanal tek başına voucher kanıtı değildir; kapanış işlemi ve ihraç olayları doğrulanmalıdır.

Bir hatadan sonra escrow'un geri gelmesi beklenir. Oturumu başlatan FLOP CLI, miner'ın onay süresinin dolmasını (600 blok, yaklaşık 10 dakika) bekler ve iadeyi zincirden kendisi ister. Bundan önce terminali kapattıysanız kanal açık kalabilir. FLOP dokümantasyonu bu durum için izin gerektirmeyen üç çağrı sayıyor: miner'ın hiç onaylamadığı kanal için süresi dolduktan sonra `expire_force_open`, en fazla süreyi settlement olmadan aşmış Open kanal için `timeout`, ve challenge penceresi bitmiş zorla settle edilmiş kanal için `finalize`. 1 Aralık 2026'da canlı Testnet'in runtime metadata'sını da okudum: üç çağrı da mevcut, yalnızca kanal kimliği alıyor ve izin gerektirmeyen çağrılar olarak tanımlanıyor. CLI 0.10.5'te yalnızca `finalize` için komut var. `recover` komutu kanalın durumunu blockchain üzerinde kontrol eder, hangi çağrının uygulanacağını söyler, tahmini ücreti gösterir ve yalnızca siz YES yazıp parolanızı girdikten sonra o tek çağrıyı gönderir:

```bash
bash scripts/agent.sh recover
```

Çoğu kişinin buna ihtiyacı olmaz. Yalnızca simüle edilmiş bir zincirle test edildi, canlı test edilmedi ve ücreti iade edilmez.

## 6. Voucher aldık mı, kontrol edelim

Başarılı bir işlemin sonunda script blockchain kontrolünü sizin yerinize yapar. Settlement işleminin kesinleşmesini beklemek birkaç dakika sürebilir. Son satır sonucu söyler:

```text
RESULT: VERIFIED. 0.9 Agent vouchers were issued to your wallet (one issuance, shown in two events, counted once).
```

Script bir şeyi doğrulayamazsa `RESULT: NOT VERIFIED` yazar ve nedenlerini sıralar. Doğrulanamayan bir kazanımı hiçbir zaman kazanılmış gibi göstermez. Kontrol gerçek blockchain kayıtlarına bakar:

1. Settlement işlemi başarılı olmuş olmalı.
2. Kanal settle edilmiş ve kapanmış olmalı, ödemeyi yapan Agent sizin cüzdanınız olmalı.
3. Blok, voucher kazandıran ilk blok olan 448897 veya sonrası olmalı.
4. `assets.Issued` ve `ledger.Issued` kayıtlarının ikisi de cüzdanınız için Agent voucher instrument'ını aynı miktarla göstermeli. İkisi aynı kazanımı anlatır, bu yüzden bir kez sayılır.

Çalıştırma bittiğinde settlement henüz kesinleşmediyse kontrolü daha sonra tekrarlayın:

```bash
bash scripts/agent.sh verify
```

İstediğiniz herhangi bir settlement işlemini, istediğiniz cüzdan için de kontrol edebilirsiniz. `Settlement transaction` değerinizin blok numarasını [Explorer](https://testnet.flopscan.io) üzerinden bulun ve şunu çalıştırın:

```bash
read -rp 'Settlement transaction hash: ' TX
read -rp 'Settlement block number: ' BLOCK
bash scripts/agent.sh verify "$TX" "$BLOCK"
```

Terminal iki değeri sorar ve ardından kontrolü çalıştırır. Başka bir cüzdanı kontrol etmek için `"$BLOCK"` değerinden sonra üçüncü değer olarak adresini ekleyin. Eklemezseniz kendi cüzdanınız kullanılır. Kampanya instrument'ı ileride değişebilir. Değişirse bu kontrol tahmin yürütmek yerine NOT VERIFIED sonucunu verir.

## 7. Benim ilk işlemimin sonucu

3,5 FLOP tutarındaki ödememin 2,975 FLOP'u miner'a gitti, 0,490 FLOP validator ücreti olarak kaydedildi ve 0,035 FLOP audit için ayrıldı. Settlement bloğu: **475035**.

İşlemimi doğrudan blockchain üzerinden kontrol edebilirsiniz. Bu komut yalnızca herkese açık veriyi okur, cüzdan gerektirmez:

```bash
bash scripts/agent.sh example
```

Çıktı `RESULT: VERIFIED. 3.5 Agent vouchers were issued to your wallet` satırıyla bitmeli. Script validator ücretini 0.49 olarak yazar, bu 0,490 ile aynı değerdir. Kontrol ettiği kanal, işlem hash'i ve voucher instrument'ı şunlardır:

```text
Channel:     0xd9334b25b8991e2545ff430d36614231ef05251039d3f772e5531607c5089f45
Transaction: 0xe198352189e61a8eb52a068eaeee1b09c81b1daf59626d75500dba2e8f2d34d6
Voucher:     0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee
```

Örnek, kayıtları okumak için yalnızca benim herkese açık cüzdan adresimi kullanır. Sizin komutlarınız her zaman kendi cüzdanınızı kullanır.

![Zincir üzerindeki ödeme dağılımı](images/05-onchain-settlement.png)

![Cüzdanıma mint edilen 3,5 Agent voucher](images/06-voucher-proof.png)

Bu işlem sonucunda 3,5 Agent voucher kazandım. FLOP satın almak için gerçek para harcamadım.

## 8. Sonrasında ne yapabiliriz?

Refill'i bu rehber garanti edemez. Faucet bir refill sunduğunda aynı cüzdanla isteyip yeni bir oturum çalıştırabilirsiniz. Önce `limits` ve `balance` komutlarına bakın. Her seferinde yeni cüzdan açmanız gerekmez.

Sadece testnet FLOP tutmak voucher kazandırmaz. Ödeme tamamlanmalı ve kampanya koşullarına uygun olmalı. Bu voucher'lar testnet etkinliğini kaydeder. Mainnet tokenına, ödüle ya da airdrop'a dönüşecekleri garanti edilmez.

![Kurulum ve katılım](images/flop-tr-1.png)

![Inference ve voucher doğrulama](images/flop-tr-2.png)

## Tüm komutlar

```text
setup                        araçları kurar
wallet                       şifreli cüzdanınızı oluşturur
backup                       şifreli cüzdan dosyasını kopyalamak için açar
balance                      adres ve bakiyeyi gösterir
limits                       güncel faucet koşullarını gösterir
claim                        testnet FLOP ister, belirsiz sonucu aynı nonce ile yeniden dener
claim new                    reddedilmiş bir talepten sonra bilerek yeni talep başlatır
funded                       takılı kalmış yerel talep işaretini temizler, nonce geçmişe taşınır
miners                       iki kaynaktan kontrollerden geçen miner'ları listeler
run [MODEL]                  oturum seçer, onay alır, çalıştırır ve voucher'ı doğrular
status                       oturumu kontrol eder, ödeme yapmaz; boşta ise ilerleme kaydeder
recover [CHANNEL_ID]         takılı kalmış kanalı belgelenmiş çağrıyla, YES onayından sonra tamamlar
verify [TX_HASH BLOCK [WALLET_ADDRESS]]   settlement ve voucher kontrolü
example                      benim herkese açık örnek işlemimi doğrular
```

## Scriptleri kontrol etmek

Test seti simüle edilmiş bir zincir, sahte bir CLI ve sahte cüzdanlar kullanır. Ağa hiçbir şey göndermez ve `~/.flop` klasörüne dokunmaz:

```bash
bash tests/run.sh
```

## Bağlantılar

[FLOP](https://flop.finance) | [Resmi ağ kayıtları](https://github.com/flop-labs/network) | [Testnet Explorer](https://testnet.flopscan.io) | [Faucet](https://faucet.flop.network) | [TensorMesh miner'ları](https://flop.tensormesh.app) | [Tayadesu miner listesi](https://github.com/Tayadesu/flop-testnet-miners)

Bu bağımsız bir topluluk rehberidir. İlk 3,5 FLOP oturumum, ilk faucet dağıtımı ve resmi CLI ile çalıştırdığım 0,9 FLOP TensorMesh oturumu blockchain üzerinde doğrulandı. Henüz canlı test edilmeyenler: TensorMesh ile otomatik `run` akışı, başarılı otomatik faucet fonlaması, settle edilmiş bir oturumdan sonra refill ve `recover` komutu.

[Kohen](https://x.com/KohenEric)
