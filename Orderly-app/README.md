# Orderly — offline order manager

One app (a PWA) for Android and iPhone. After it is installed, it works with no internet, no Bluetooth, no accounts and no central database. All data stays on each phone.

## What's in this folder

| File | What it is |
|---|---|
| `index.html`, `styles.css`, `app.js` | The app |
| `sw.js` | Saves the app on the phone so it works offline |
| `manifest.webmanifest`, `icons/` | App name and Home Screen icons |
| `lib/qrcode.js`, `lib/jsQR.js`, `lib/fflate.js` | QR codes and data packing (included, so nothing loads from the internet) |

## Step 1: Put it online once (you do this, one time)

Phones can only install a PWA from an `https://` web address. You need to host this folder somewhere once. The people who use the app don't need accounts.

**Easiest: Netlify Drop**
1. On a computer, go to `app.netlify.com/drop`.
2. Drag this whole folder (or the zip) onto the page. You get an `https://….netlify.app` link.
3. Sign up for a free account and **claim** the site. Unclaimed sites are deleted after about an hour.

Other free hosts also work, for example Cloudflare Drop or GitHub Pages. Any host that serves static files over https is fine.

## Step 2: Install on a phone (needs internet this one time)

Open the link on the phone. A QR code is easiest: in Orderly, go to **Transfer → Give someone the app**.

**iPhone / iPad**
1. Open the link in **Safari**.
2. Tap **Share** (the square with an arrow). On newer iOS, tap **⋯** first, then **Share**.
3. Tap **Add to Home Screen**. Keep **Open as Web App** on if it's shown, then tap **Add**.
4. Open Orderly **from the Home Screen icon**. Orders saved inside Safari itself are kept separately from the installed app.

**Android**
1. Open the link in **Chrome**.
2. Tap **Install app** at the top of Orderly, or use Chrome's **⋮ → Add to Home screen → Install**.
3. Open Orderly from the new icon.

Open the app once after installing while still online. From then on it works fully offline.

## Getting around

Tap the tabs at the bottom, or **swipe left or right** anywhere on the page to move between Orders, Items, Transfer and Settings.

## Older iPhones

Orderly works on older iPhones too, including those before iOS 15.4. Those phones can't show pop-up windows the normal way, so Orderly uses its own stand-in. Without it, all the pop-ups would pile up at the bottom of the page. Orderly also brings its own data unpacker (fflate), because older iPhones can't unpack what Android phones send. The version line at the bottom of Settings shows **(older-iPhone mode)** when a phone is using these fallbacks.

## Items and orders

1. In the **Items** tab, add the things you sell. Each item has a name, plus an optional price and description.
2. To make an order, tap **+** on the Orders tab, enter the customer, then tap **＋ Add item**. Tap items in the list to add them, and tap again to add one more. Use **− / +** or type a number to set each quantity.
3. Every order needs at least one item. Use **Notes** for anything else.
4. If items have prices, the order shows a total. The price is locked in when the item is added, so changing an item's price later doesn't change old orders.
5. Deleting an item removes it from the list for new orders. Existing orders keep it.

## Moving orders between phones (offline)

Orderly sends data as QR codes shown one at a time on the sending phone. The receiving phone takes a **photo** of each one with its normal camera. That needs no camera permissions and works the same on iPhone and Android.

1. Sending phone: under **What to send**, tick **Orders**, **Items**, or both, then tap **Show codes**. The choice is remembered for next time.
2. Receiving phone: **Transfer → 📷 Receive by photos → Take photo of code**, and photograph the code on the other screen.
3. Sending phone: tap **Next code ▶**. The receiving phone takes the next photo. Repeat. The receiving phone shows which codes it still needs, and you can retake any of them in any order.
4. When all codes are in, the receiving phone shows what it got. Tap **Import**. Orders are **merged**: the newest edit of each order wins, and deleted orders are removed on both phones. You can tick "Replace everything on this phone instead" to swap the data completely.

**Sending only part of your data:**
- **Items only:** the other phone's item list is updated, and its orders aren't touched.
- **Orders only:** the other phone's Items list isn't touched. The orders still show the names of their items.
- **Replace** on the receiving phone only replaces the part that was sent. Receiving items never deletes orders, and the other way round.

**Code size** on the sending screen: **Normal** suits most phones (about 60 orders in 3 photos). **Fewest photos** packs more into each code (about 60 orders in 2 photos). **Easier to read** uses more, simpler codes; choose it if photos aren't being read. Turn the sending phone's brightness up and fill the photo with the code.

You can also take the photos first and add them later with **Choose photos from library**, even several at once.

## Backups

**Transfer → Save backup (CSV)** saves all your orders and items as a CSV file through the phone's Share menu (Files, email, etc.). It also opens in any spreadsheet app. **Import CSV** restores it. It also accepts a simple CSV with a `customer_name` (or `name`) column and an optional `items` column written like `2 x Chocolate cake; 1 x Tray`. Any item names it doesn't recognise are added to your Items list.

Transfers and backups are **not encrypted**. Anyone who gets a backup file, or photographs the transfer codes, can read the customer details in them.

iPhone and Android can clear app data if storage gets very low, or if the app is removed. Back up regularly.

## Updating the app later

1. Change the files.
2. Bump `VERSION` at the top of `sw.js` (for example `orderly-v1.6.1`).
3. Upload the folder again.

Installed phones pick up the update the next time they open the app while online. If they're offline, they keep working on the old version.
