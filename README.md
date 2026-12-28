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
- Hàng đợi hiện trong bộ nhớ: Render khởi động lại là mất yêu cầu chưa kéo. Trước khi dùng thật phải thay kho bền và nối app SUMI MANAGEMENT kéo/ack + xác nhận Messenger. Web hiện vẫn gửi đặt bàn qua Messenger soạn sẵn, chưa gọi endpoint này.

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
