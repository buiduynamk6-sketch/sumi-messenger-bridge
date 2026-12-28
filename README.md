# Máy chủ trung gian Messenger — SUMI MANAGEMENT

Luồng: khách nhắn Page **SUMI Yakiniku Sơn La** → Meta webhook → máy chủ này → app SUMI tự đọc, thêm đặt bàn và soạn trả lời → máy chủ này gửi câu trả lời lại Messenger.

Máy chủ không cần mật khẩu Facebook. Không đưa mật khẩu, App Secret, Page access token hay khóa nhận dữ liệu vào chat hoặc file mã nguồn; chỉ đặt trong phần Environment/Secrets của nhà cung cấp máy chủ.

## Địa chỉ sau triển khai

Nếu địa chỉ máy chủ là `https://sumi-messenger-bridge.onrender.com` thì:

- Webhook Meta: `https://sumi-messenger-bridge.onrender.com/webhook/messenger`
- Kiểm tra sức khỏe: `https://sumi-messenger-bridge.onrender.com/health`

Tên miền thật chỉ có sau khi Nam chọn/tạo dịch vụ máy chủ.

## Biến môi trường

| Biến | Ý nghĩa |
|---|---|
| `FACEBOOK_PAGE_ID` | `1485452681324442` |
| `META_VERIFY_TOKEN` | Chuỗi bí mật tự tạo, nhập giống nhau ở Meta và máy chủ |
| `META_APP_SECRET` | App Secret của Meta app |
| `PAGE_ACCESS_TOKEN` | Token của Page SUMI, chỉ lưu ở máy chủ trung gian |
| `META_GRAPH_VERSION` | Mặc định `v23.0` |
| `SUMI_APP_BASE_URL` | Địa chỉ HTTPS công khai của app SUMI, không có `/actions` ở cuối |
| `SUMI_INGEST_KEY` | Khóa tạo trong app: Đặt bàn → Messenger |
| `OUTBOX_POLL_MS` | Chu kỳ lấy câu trả lời, mặc định `10000` |

App SUMI phải truy cập được từ máy chủ trung gian qua HTTPS và nhận `POST /actions`. Nếu app chỉ chạy exe trong mạng quán thì máy chủ trên mạng chưa gọi vào được; cần bản app công khai an toàn hoặc đường hầm riêng. Không mở toàn bộ app quán ra mạng chỉ để nhận đặt bàn.

## Chạy và kiểm chứng tại máy

```sh
npm test
npm start
```

Kiểm chứng gồm chữ ký đúng/sai, bỏ tin echo, chống trùng, gửi sự kiện vào app giả lập, lấy hộp thư đi, gửi Messenger giả lập và báo đã gửi.

## Triển khai rẻ

Phương án thử rẻ nhất: Render Free dùng file `render.yaml`. Bản miễn phí có thể ngủ khi không có truy cập, lần nhắn đầu có thể chậm hoặc webhook bị Meta thử lại; chỉ hợp để thử. Khi mở quán thật nên dùng gói luôn bật của Render hoặc máy chủ nhỏ tương đương để không lỡ tin.

Không tự đăng ký dịch vụ trả phí. Nam cần tự tạo/chọn tài khoản nhà cung cấp và xác nhận gói.

## Bước Nam bấm ở Meta

1. Vào Meta for Developers, tạo app cho SUMI và thêm sản phẩm Messenger.
2. Kết nối Page **SUMI Yakiniku Sơn La**, cấp quyền nhắn tin cho Page.
3. Tạo Page access token, dán thẳng vào Environment của máy chủ trung gian, không gửi qua chat.
4. Trong Messenger → Webhooks, nhập Callback URL ở trên và Verify Token trùng `META_VERIFY_TOKEN`.
5. Đăng ký các trường `messages`, `messaging_postbacks` cho Page.
6. Lấy App Secret dán thẳng vào Environment của máy chủ trung gian.
7. Trong app SUMI, vào Đặt bàn → Messenger, tạo khóa nhận dữ liệu và dán vào `SUMI_INGEST_KEY` của máy chủ.
8. Nhắn thử Page một tin đủ tên, số điện thoại, ngày, giờ, số người; kiểm tra đặt bàn và câu trả lời.

Meta có thể yêu cầu xét duyệt quyền `pages_messaging` trước khi khách thật ngoài nhóm thử nghiệm nhắn được. Chỉ Nam, chủ Page, bấm xác nhận và gửi xét duyệt được.


## Đặt bàn từ web SUMI (chuẩn bị, chưa nối app thật)

- `POST /booking` nhận JSON `{date,time,people,name,phone,course,note,idempotencyKey}` từ web `https://sumi-yakiniku-son-la.onrender.com` (đổi bằng biến `WEB_ORIGIN`), kiểm tra dữ liệu, chống spam 5 lượt/10 phút/IP, đưa vào hàng đợi.
- `GET /booking/queue` và `POST /booking/ack` `{id}` dành cho app quán kéo về, bắt buộc header `x-sumi-ingest-key` đúng `SUMI_INGEST_KEY`.
- Hàng đợi ghi file JSON nguyên tử + bản sao `.bak` (`BOOKING_DATA_FILE`, mặc định `data/booking.json` trong thư mục chạy): tiến trình khởi động lại trên cùng đĩa không mất yêu cầu chưa ack. Web `dat-ban.html` đã gọi endpoint này.

## Tích điểm web ↔ app (làm 28/12/2026, chưa deploy bản này)

App SUMI MANAGEMENT là nguồn chính của sổ điểm. Cầu nối giữ bản sao để web
tra điểm và hàng đợi yêu cầu đổi điểm từ web cho app kéo về duyệt.

- `POST /loyalty/members` (khóa ingest): app tạo/cập nhật khách, đặt PIN tra điểm.
- `POST /loyalty/events` (khóa ingest): app gửi `earn` (amountVnd hoặc points),
  `redeem`, `reverse` (đảo theo invoiceId gốc khi hủy thanh toán/hoàn tiền),
  `adjust`. Chống trùng bằng `idempotencyKey` mặc định `loại:mã hóa đơn`.
- `POST /loyalty/lookup` (web, CORS): số điện thoại + PIN, sai PIN trả lỗi chung,
  giới hạn 10 lượt/10 phút/IP, trả token 15 phút + điểm/hạng/lịch sử/ưu đãi.
- `POST /loyalty/redeem-request` (token): khách xin đổi, điểm bị giữ tạm.
- `GET /loyalty/queue`, `POST /loyalty/ack` `{id,approved,reason}` (khóa ingest):
  app kéo yêu cầu đổi, duyệt mới trừ điểm thật, ack lại không trừ hai lần.
- `GET /loyalty/config`: tỷ lệ dự kiến + danh mục đổi, cờ `draft`.

Tỷ lệ dự kiến chờ Nam duyệt: 10.000đ = 1 điểm, 1 điểm = 500đ khi đổi
(hoàn khoảng 5%). Chỉnh bằng `LOYALTY_EARN_VND_PER_POINT`,
`LOYALTY_REDEEM_POINT_VALUE_VND`, duyệt xong đặt `LOYALTY_DRAFT=false`.

Lưu bền: `LOYALTY_DATA_FILE` ghi JSON nguyên tử. Render gói free đĩa là tạm,
khởi động lại có thể mất bản sao trên cầu nối; mở quán thật phải gắn
Persistent Disk (đường dẫn `/var/data`) hoặc Postgres, và app đồng bộ lại
sổ điểm khi cầu nối trống. Hộp thư đi phía app: `src/app-loyalty-client.mjs`
ghi sự kiện ra đĩa trước khi gửi, mất mạng không mất, có mạng gửi tiếp.

Chưa xong để chạy thật: deploy bản cầu nối này lên Render, app SUMI
MANAGEMENT gửi sự kiện sau thanh toán/hủy/hoàn và kéo hàng đợi đổi điểm,
Nam duyệt tỷ lệ điểm.


## Kiến trúc chốt 28/12/2026: POS LAN là nguồn chính

- POS chạy mạng LAN quán (máy chủ quán/exe), nhân viên cùng WiFi quán vào POS.
- QR gọi món chỉ dùng mạng quán: QR trỏ địa chỉ LAN của máy chủ POS, khách
  nối WiFi quán mới quét/mở được; ngoài mạng quán không gọi món được. QR
  không đi qua cầu nối này và Chủ quán không nhập tay địa chỉ công khai.
- Web SUMI xem qua internet: giới thiệu, thực đơn, đặt bàn, tra tích điểm.
- Cầu nối này đồng bộ phần cần ra web: thực đơn/giá/hết món (POS đẩy lên),
  đặt bàn web (app kéo về POS), tích điểm/đổi điểm. Mất internet POS/QR LAN
  vẫn chạy, sự kiện xếp hàng phía app gửi tiếp khi có mạng.

## Thực đơn đồng bộ POS -> web

- `POST /menu` (khóa ingest): app đẩy ảnh chụp `{categories, items}` đúng
  dạng thực đơn khách xem (món lẻ đang bán, giá, hết món, vị, nửa phần;
  không giá vốn). Ảnh chụp mới thay ảnh cũ, ghi `syncedAt` + `version`.
- `GET /menu` (công khai, CORS cho web SUMI): web đọc thực đơn/giá/hết món
  mới nhất; chưa đồng bộ lần nào trả 404 `menu_not_synced`, web dùng thực
  đơn tĩnh dự phòng.
- Lưu JSON nguyên tử vào `MENU_DATA_FILE`; đĩa Render free là tạm, app đẩy
  lại ở lần đồng bộ sau là khôi phục.

## Khu riêng chủ quán: báo cáo kết ca

Mỗi ngày kết ca, POS LAN đóng gói báo cáo ngày đẩy lên cầu nối; ở nhà mở
`https://sumi-messenger-bridge.onrender.com/owner` đăng nhập bằng mã riêng
chủ quán là xem được lịch sử các ngày. Không link trên web khách, trang
`noindex`, dữ liệu nhạy cảm chỉ Chủ quán + Vợ chủ quán (app chỉ hai vai đó
kết ca/đẩy được).

- `POST /owner/reports` (khóa ingest): app đẩy `{reportId, bizDate,
  shiftLabel, closedBy, closedAt, note, summary{revenue, invoiceCount,
  cash, transfer, card, voidCount, voidAmount, refundCount, refundAmount,
  guestCount, tableTurns, pointsEarned, pointsRedeemed}, topItems,
  invoices, inventory{lowStock, soldOut}, reservations, staff}`. Chống
  trùng theo `reportId`; mất mạng app xếp hàng đẩy tiếp.
- `POST /owner/login` `{code}`: mã riêng chủ quán lấy từ biến
  `OWNER_ACCESS_CODE` đặt trên Render (không nằm trong mã nguồn/chat);
  chưa đặt mã thì khu chủ quán khóa hẳn (503). Sai mã giới hạn 10 lượt/10
  phút/IP. Đúng mã nhận token phiên 12 giờ.
- `GET /owner/reports`, `GET /owner/reports/<reportId>` (token chủ quán):
  lịch sử và chi tiết báo cáo. Không token trả 401.

Giới hạn: Render gói free đĩa là tạm, khởi động lại có thể mất báo cáo đã
đẩy (app còn bản gốc, đẩy lại chống trùng). Mở quán thật cần Persistent
Disk hoặc Postgres cho `OWNER_REPORT_DATA_FILE` (và các file dữ liệu khác).

## Ba web thống nhất 28/12/2026
- Web app SUMI MANAGEMENT: bản Space link chia sẻ mới nhất, tại quán ưu tiên POS LAN.
- Web chủ quán: `/owner`, báo cáo kết ca, mã riêng `OWNER_ACCESS_CODE`.
- Web QR gọi món: chỉ trong WiFi quán, POS cấp QR riêng từng phiên bàn; cầu nối không có `/order` công khai.
- Cổng vào chung: `/manage`, trạng thái đồng bộ `/manage/status`. Web khách có `quan-ly.html`, `chu-quan.html`, `qr-goi-mon.html` trỏ đúng ba nơi trên, không giữ dữ liệu riêng.

## Web nhân viên (làm 28/12/2026)

Exe POS LAN là nguồn chính của nhân viên/ca/chấm công/lương. Exe đẩy ảnh
chụp lên cầu nối, nhân viên mở web `nhan-vien.html` đăng nhập bằng đúng tài
khoản app SUMI để xem ca, giờ công, lương của chính mình và gửi yêu cầu.
Nhân viên không xem doanh thu, giá vốn hay lương người khác.

- `POST /employee/snapshot` (khóa ingest, tối đa ~2MB): exe đẩy
  `{syncedAt, soldOut:[tên món], employees:[{staffId, username, displayName,
  position, employmentType, hourlyRate, passwordHash, schedules, attendance,
  payroll, advances, requests}]}`. `passwordHash` dạng app
  `pbkdf2$iterations$saltBase64$hashBase64` (PBKDF2-HMAC-SHA256), chỉ lưu
  phía máy chủ để kiểm tra đăng nhập, không bao giờ trả ra API. Ảnh chụp
  mới thay ảnh cũ; ảnh chụp rỗng nhân viên bị bỏ qua để exe lỗi không xóa
  sạch đăng nhập.
- `POST /employee/login` `{username,password}` (web, CORS): đúng trả token
  phiên 12 giờ (HMAC bằng `SUMI_INGEST_KEY`) + `{staffId,displayName,
  position}`; sai trả 401 `invalid_credentials` chung cho mọi trường hợp,
  giới hạn 10 lượt/10 phút/IP. Chưa đặt `SUMI_INGEST_KEY` trả 503.
- `GET /employee/me` (Bearer token): `{syncedAt, soldOut, employee}` chỉ của
  chính nhân viên đó, không `passwordHash`. `employee.requests` gộp yêu cầu
  trong ảnh chụp exe + yêu cầu web chưa được exe nhập, chống trùng theo
  `externalId`/`id`/`kiboId`.
- `POST /employee/requests` (Bearer token): `{kind: off|available|swap|
  report_stock, workDate, scope: full|lunch|evening, note (≤500 ký tự),
  idempotencyKey}`. Mới trả 201 `pending`; gửi lại cùng `idempotencyKey`
  của cùng nhân viên trả 200 cùng `id`.
- `GET /employee/queue` (khóa ingest): yêu cầu web đang chờ exe nhập.
- `POST /employee/ack` (khóa ingest) `{id, kiboId}`: exe đã nhập yêu cầu
  vào app; yêu cầu rời hàng đợi, vẫn hiện trong `me.requests` với trạng
  thái `imported` tới khi ảnh chụp mang bản đã duyệt về.

Lưu bền: `EMPLOYEE_DATA_FILE` (render.yaml đặt `/var/data/employee.json`)
ghi JSON nguyên tử. Giới hạn đĩa tạm Render free: khởi động lại có thể mất
ảnh chụp + yêu cầu web chưa ack (exe đồng bộ lại ảnh chụp ở lần đẩy sau,
nhưng yêu cầu chưa kéo thì mất). Mở quán thật cần Persistent Disk hoặc
Postgres. Chưa đồng bộ lần nào thì nhân viên chưa đăng nhập được; web báo
rõ bằng tiếng Việt.


## Đặt bàn chọn khu vực/bàn + thành viên tự đăng ký + Messenger tự động (28/12/2026)

### Đặt bàn chọn khu vực/bàn mong muốn
- Web `dat-ban.html` có ô chọn khu vực/bàn mong muốn (Không chọn, Gần bếp
  than, Trong nhà yên tĩnh, Gần cửa sổ, Bàn 1–Bàn 10). Ghi rõ trên web:
  chỉ là mong muốn, quán xác nhận mới giữ được.
- `POST /booking` nhận thêm trường tùy chọn `tablePreference` (chuỗi tối
  đa 60 ký tự); `GET /booking/queue` trả nguyên trường này cho exe.
  Chống trùng `idempotencyKey` và giới hạn 5 lượt/10 phút/IP giữ nguyên.

### Thành viên tự đăng ký, QR, voucher, giới thiệu bạn
Quán chưa dùng mã xác minh qua tin nhắn: khách đăng ký bằng số điện thoại
+ PIN tự đặt, lần đầu tới quán nhân viên xác nhận tại quầy. Web nói rõ
điều này, không hứa OTP/SMS.

- `POST /loyalty/register` `{phone,name,pin,referralCode?}` (web, CORS,
  giới hạn 5 lượt/10 phút/IP): tạo thành viên `pending`, cấp `memberCode`
  (dạng `SUMI-XXXXXX`, web vẽ QR từ mã này) và `referralCode` riêng
  (`SUMI-GT-XXXXXX`). Trùng số điện thoại đã có trả 409
  `phone_already_registered`, không lộ PIN. Mã giới thiệu sai/chưa active
  trả 422 `invalid_referral_code`.
- `GET /loyalty/register-queue`, `POST /loyalty/register-ack`
  `{id,approved,reason}` (khóa ingest): exe kéo đăng ký chờ xác nhận về,
  quán xác nhận tại quầy rồi ack. Duyệt thì thành viên `active`; có mã
  giới thiệu hợp lệ thì người giới thiệu +20 điểm và người mới +20 điểm,
  ghi lịch sử, chống cộng trùng theo mã đăng ký (ack lại không cộng hai
  lần). Từ chối thì thành viên `rejected`, không cộng điểm.
- `POST /loyalty/lookup` trả thêm `status`, `memberCode`, `referralCode`,
  `vouchers` (voucher đã duyệt kèm mã), `redeemRequests` (trạng thái yêu
  cầu đổi), lịch sử kèm `voucherCode`. Thành viên `pending` tra điểm được
  nhưng chưa xin đổi điểm được (`member_pending`).
- Voucher dùng cơ chế đổi điểm hiện có: khách xin đổi, quán duyệt qua
  `POST /loyalty/ack` thì cấp mã voucher `SUMI-VC-XXXXXX`, trả trong ack,
  trong `vouchers`, `redeemRequests` và lịch sử điểm.

### Dữ liệu bền phần làm được, không nâng gói
Mọi kho JSON của cầu nối (loyalty, employee, menu, owner, booking,
messenger) ghi nguyên tử (file tạm + đổi tên) kèm bản sao `.bak`; file
chính hỏng/rỗng thì tự khôi phục từ `.bak`. Hàng đợi chưa ack (đặt bàn,
đăng ký, đổi điểm, yêu cầu nhân viên, hộp thư Messenger) không mất khi
tiến trình khởi động lại trên cùng một đĩa. `GET /manage/status` báo
`stores.<kho>.{configured,hasData,lastSavedAt,recoveredFromBackup}` và
số lượng từng hàng đợi.

GIỚI HẠN THẬT: Render gói free đĩa là tạm và dịch vụ ngủ sau khoảng 15
phút không truy cập. Triển khai lại hoặc Render cấp máy mới có thể mất cả
file chính lẫn `.bak`; cơ chế trên chỉ chống hỏng file và khởi động lại
tiến trình trên cùng đĩa, KHÔNG bền tuyệt đối. POS/exe là nguồn chính:
thực đơn, nhân viên, báo cáo kết ca exe đẩy lại được; đặt bàn/đăng
ký/tin Messenger chưa kịp kéo về exe trước khi mất đĩa thì mất. Mở quán
thật cần Persistent Disk (đường dẫn `/var/data`, các biến `*_DATA_FILE`
đã trỏ sẵn trong `render.yaml`) hoặc Postgres.

### Messenger tự động (phần chuẩn bị được)
- Webhook `GET /webhook/messenger`: đúng `META_VERIFY_TOKEN` mới trả
  challenge; chưa đặt token thì từ chối hẳn. `POST` bắt buộc chữ ký
  `x-hub-signature-256` đúng `META_APP_SECRET`, sai bị chặn 403.
- Tin khách vào hộp thư bền (`MESSENGER_DATA_FILE`), chống trùng theo mã
  tin của Meta kể cả sau khởi động lại trên cùng đĩa.
- Tin đặt bàn đủ tên/số điện thoại/ngày/giờ/số người: tự tạo mục trong
  hàng đợi đặt bàn (`source: "messenger"`, kèm `tablePreference` nếu khách
  nhắn bàn/khu vực) cho exe kéo về như đặt bàn web. Thiếu thông tin: xếp
  hàng `awaiting_info` kèm danh sách thiếu và câu hỏi thêm soạn sẵn. Tin
  thường: `awaiting_staff` chờ nhân viên.
- Câu trả lời chỉ gửi thật khi đủ `META_VERIFY_TOKEN` + `META_APP_SECRET`
  + `PAGE_ACCESS_TOKEN` thật; khi đó `messengerConfigured: true` trong
  `/health` và `/manage/status`. Chưa đủ thì `messengerConfigured: false`,
  câu trả lời nằm ở `replyDraft` với `replyStatus: "queued_no_token"`,
  không gửi gì ra ngoài, không bịa token.
- `GET /messenger/queue`, `POST /messenger/ack` `{id}` (khóa ingest): exe
  kéo tin chờ xử lý về, ack khi nhân viên đã xử lý.
- Lưu ý: khi đã dùng hàng đợi đặt bàn cho exe thì không cần
  `SUMI_APP_BASE_URL` nữa; cầu nối không gửi tin vào app cũ để một yêu cầu
  không bị tạo hai nơi.

## Lịch trống đặt bàn buổi tối (28/12/2026, Nam chốt)

Đặt bàn qua web **chỉ buổi tối** (mặc định nhận khách dự kiến
17:00–21:00); buổi trưa quán chỉ nhận đặt qua điện thoại. Web khóa giờ
trưa và không ghi số điện thoại chưa chốt. `POST /booking` ngoài khung
tối trả 422 `time_evening_only` kèm `evening{start,end}`.

- `POST /booking/availability` (khóa ingest `x-sumi-ingest-key`): exe POS
  đẩy ảnh chụp lịch trống mỗi lần đồng bộ, dạng
  `{timezone, slotMinutes, eveningStart, eveningEnd, days:[{date,
  closed, note, slots:[{time, status:"available"|"full"|"closed",
  tablesLeft, maxPeople}]}]}`. Exe là nguồn sự thật duy nhất về
  còn/hết bàn; `tablesLeft:0` tự thành `full`. Ảnh chụp rỗng bị bỏ qua
  (`ignored:true`), `{clear:true}` xóa ảnh chụp. Lưu JSON nguyên tử vào
  `AVAILABILITY_DATA_FILE` (mặc định `data/availability.json`).
- `GET /booking/availability` (công khai, CORS web SUMI; tùy chọn
  `?date=YYYY-MM-DD&people=N`): trả `evening`, `lunch{webBooking:false}`,
  `synced`, `status` (`not_synced`/`synced`/`stale` khi ảnh chụp cũ hơn
  12 giờ), `syncedAt`, `days` với từng khung `webBookable` (khung trưa
  luôn `false`; nhóm vượt `maxPeople` bị đánh dấu `full` +
  `reason:"not_enough_seats"`).
- Chưa có ảnh chụp thì `synced:false, status:"not_synced", days:[]` —
  web ghi rõ chưa đồng bộ lịch trống thật, khung giờ chỉ là giờ dự kiến
  chờ quán xác nhận, không bịa còn bàn. Web `dat-ban.html` hiện ○ còn
  bàn / × hết bàn mờ khóa / ngày quán nghỉ theo dữ liệu này.
- Việc còn lại phía exe (không sửa exe trong đợt này): khi đồng bộ, exe
  tính lịch trống từ bàn/đặt bàn trong app rồi POST ảnh chụp như trên
  cùng khóa ingest đang dùng cho `/menu`, `/booking/queue`.

## Gmail khách + mail đồng ý/từ chối đặt bàn (28/12/2026)

- Web đặt bàn có ô **Gmail (không bắt buộc)**: để trống vẫn đặt được,
  điền sai định dạng bị chặn cả ở web lẫn cầu nối (`422`, trường
  `email`). `POST /booking` nhận `email`, hàng đợi
  `GET /booking/queue` trả nguyên `email` cho exe/app.
- Nhóm **trên 10 người** (`people:"10+"`) vẫn gửi yêu cầu được: khung
  giờ còn bàn hiện "Nhóm đông · quán liên hệ", không báo hết bàn chỉ
  vì vượt `maxPeople`; khung hết bàn thật vẫn khóa. Quán liên hệ xác
  nhận số người chính xác và cách ghép bàn.
- Web gửi đặt bàn tự thử lại tối đa 3 lần khi mạng chập chờn/cầu nối
  đang thức (502–504) với cùng `idempotencyKey`, nên khách chỉ ấn một
  lần, không tạo đặt bàn trùng.
- App quán bấm **Đồng ý nhận bàn** hoặc **Từ chối (hết bàn)** thì gọi
  `POST /booking/decision` `{id, decision:"accepted"|"rejected",
  reason?, tableName?, booking:{...}}` kèm khóa ingest. App gửi kèm dữ
  liệu đặt bàn của chính app nên cầu nối deploy lại mất hàng đợi (đĩa
  Render free là tạm) vẫn khôi phục đúng id gốc và gửi mail được, không
  trả `booking_not_found`; dạng phẳng của exe cũ
  (`email/name/phone/people/reservedFor`) cũng được nhận. Cầu nối gửi email về Gmail
  khách (đồng ý: ngày giờ/bàn/set; từ chối: lý do hết bàn + mời chọn
  giờ khác), ghi `decision`/`emailStatus` vào hàng đợi, chống gửi hai
  lần cho cùng quyết định đã gửi thành công.
- **Cấu hình gửi mail thật, không cần tên miền riêng:** dùng Brevo
  (miễn phí 300 mail/ngày). Tạo tài khoản Brevo bằng Gmail của quán,
  vào Senders, Domains & Dedicated IPs → Senders → Add a sender
  `SUMI YAKINIKU <buiduynamk6@gmail.com>`, bấm link xác minh Brevo gửi
  về Gmail đó. Tạo API key ở SMTP & API → API keys, dán trực tiếp vào
  Render `BREVO_API_KEY` (không qua chat), đặt
  `BOOKING_EMAIL_FROM=SUMI YAKINIKU <buiduynamk6@gmail.com>`, tùy chọn
  `BOOKING_EMAIL_REPLY_TO=buiduynamk6@gmail.com`. Brevo có thể hiện
  địa chỉ gửi dạng @brevosend.com vì Gmail là thư miễn phí, khách trả
  lời vẫn về Gmail quán. Không có khóa Brevo mới dùng `RESEND_API_KEY`
  (Resend bắt xác minh tên miền). Chưa đủ khóa + địa chỉ gửi, endpoint trả
  `emailStatus:"not_configured"` và `/manage/status` báo
  `bookingEmailConfigured:false` — app phải hiện rõ "chưa gửi mail",
  không báo đã gửi. Khách không điền Gmail trả `emailStatus:"no_email"`.
  Gửi thất bại trả 502 `emailStatus:"failed"` để app báo chưa gửi được.
