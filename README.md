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
