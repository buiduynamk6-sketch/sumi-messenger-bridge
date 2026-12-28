// Cổng web quản lý SUMI tại /manage trên cầu nối.
// Không giữ dữ liệu riêng: POS LAN là nguồn chính, app SUMI MANAGEMENT là
// nơi vận hành, /owner là báo cáo kết ca, QR gọi món chỉ chạy trong WiFi quán.
const WEB = "https://sumi-yakiniku-son-la.onrender.com";
export const MANAGE_LINKS = {
  portal: WEB,
  booking: WEB + "/dat-ban.html",
  loyalty: WEB + "/#thanh-vien",
  employee: WEB + "/nhan-vien.html",
  management: WEB + "/quan-ly.html",
  ownerPage: WEB + "/chu-quan.html",
  ownerReports: "/owner",
  qrGuide: WEB + "/qr-goi-mon.html",
  managementApp: "/manage",
  customerWeb: WEB,
};

export const MANAGE_PAGE_HTML = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>SUMI — Cổng quản lý</title>
<style>
:root{--bg:#0d0b09;--card:#1a1510;--line:#3a2d1d;--text:#f2e9d8;--muted:#b8a888;--gold:#c8a15a}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:980px;margin:auto;padding:28px 18px 56px}h1{font-size:34px;margin:8px 0}.mark{color:var(--gold);font-size:44px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;margin-top:24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px}
.card h2{margin:0 0 10px;font-size:21px}.card p{color:var(--muted);line-height:1.55}
a.btn{display:inline-block;margin-top:10px;background:var(--gold);color:#171106;text-decoration:none;font-weight:750;padding:12px 16px;border-radius:11px}
.status{margin-top:22px;border:1px solid var(--line);border-radius:16px;padding:18px;background:#120e0a}
.status li{margin:8px 0;color:var(--muted)}b{color:var(--text)}
</style></head><body><main>
<div class="mark">炭</div><h1>SUMI — Cổng quản lý</h1>
<p>POS trong mạng LAN quán là nguồn chính. Tất cả web dưới đây dùng chung một hệ đồng bộ, không nhập dữ liệu hai nơi.</p>
<section class="grid">
<article class="card"><h2>Web quán — cổng chính</h2><p>Một link duy nhất cho khách, nhân viên và chủ quán.</p><a class="btn" href="${MANAGE_LINKS.portal}">Mở cổng SUMI</a></article>
<article class="card"><h2>Đặt bàn</h2><p>Khách gửi yêu cầu, exe tại quán kéo về chờ xác nhận.</p><a class="btn" href="${MANAGE_LINKS.booking}">Mở đặt bàn</a></article>
<article class="card"><h2>Tích điểm</h2><p>Khách tra điểm và đổi ưu đãi bằng số điện thoại với mã PIN.</p><a class="btn" href="${MANAGE_LINKS.loyalty}">Mở tích điểm</a></article>
<article class="card"><h2>Nhân viên</h2><p>Ca làm, lương, chấm công, xin nghỉ và đổi ca đồng bộ với exe.</p><a class="btn" href="${MANAGE_LINKS.employee}">Mở web nhân viên</a></article>
<article class="card"><h2>Quản lý</h2><p>Trạng thái đồng bộ toàn hệ SUMI.</p><a class="btn" href="${MANAGE_LINKS.management}">Mở quản lý</a></article>
<article class="card"><h2>Chủ quán xem kết ca</h2><p>Báo cáo từng ngày POS đẩy lên, nhập mã riêng chủ quán mới xem được.</p><a class="btn" href="/owner">Mở khu chủ quán</a></article>
<article class="card"><h2>QR gọi món trong quán</h2><p>Khách nối WiFi quán rồi quét QR riêng của bàn do POS cấp. Ngoài mạng quán không gọi món được; không có link gọi món công khai.</p><a class="btn" href="${MANAGE_LINKS.qrGuide}">Xem hướng dẫn QR</a></article>
</section>
<section class="status"><h2>Trạng thái đồng bộ</h2><ul id="status"><li>Đang kiểm tra cầu nối…</li></ul></section>
</main><script>
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
fetch("/manage/status").then(r=>r.json()).then(j=>{
 const rows=[
  ["Cầu nối",j.ok?"Đang chạy":"Chưa rõ"],
  ["Thực đơn web",j.menuSynced?("Đã đồng bộ "+esc(j.menuSyncedAt||"")):"Chưa có bản đồng bộ từ POS, web khách dùng thực đơn dự phòng"],
  ["Tích điểm",j.loyaltyDraft?"Đang dự kiến":"Đã chốt "+Number(j.earnVndPerPoint).toLocaleString("vi-VN")+"đ = 1 điểm, 1 điểm = "+Number(j.redeemPointValueVnd).toLocaleString("vi-VN")+"đ"],
  ["Khu chủ quán",j.ownerConfigured?"Đã đặt mã riêng":"Chưa đặt mã riêng trên Render, khu chủ quán đang khóa"],
  ["Nhân viên",j.employeeSyncedAt?("Đã đồng bộ "+esc(j.employeeSyncedAt)):"Exe chưa đẩy dữ liệu nhân viên"],
  ["QR gọi món","Chỉ mạng LAN quán, POS cấp QR riêng từng phiên bàn"],
  ["Messenger tự động",j.messengerConfigured?"Đã cấu hình đủ, tin đặt bàn tự vào hàng đợi và quán trả lời tự động":"Chưa cấu hình đủ (thiếu verify token, app secret hoặc Page access token): tin vẫn vào hàng đợi, câu trả lời soạn sẵn chờ, chưa gửi tự động"],
  ["Hàng đợi chờ exe","Đặt bàn "+(j.queues?.bookingPending??0)+" · Đổi điểm "+(j.queues?.loyaltyRedeemPending??0)+" · Đăng ký thành viên "+(j.queues?.loyaltyRegisterPending??0)+" · Yêu cầu nhân viên "+(j.queues?.employeeRequestPending??0)+" · Messenger chờ thông tin "+(j.messenger?.awaitingInfo??0)],
  ["Kho dữ liệu cầu nối",Object.entries(j.stores||{}).map(([k,v])=>k+": "+(v.hasData?"có dữ liệu":"chưa có dữ liệu")+(v.lastSavedAt?", ghi cuối "+v.lastSavedAt:"")+(v.recoveredFromBackup?", vừa khôi phục từ bản sao":"")).join(" · ")||"Chưa rõ"]
 ];
 document.getElementById("status").innerHTML=rows.map(r=>"<li><b>"+esc(r[0])+":</b> "+esc(r[1])+"</li>").join("");
}).catch(()=>{document.getElementById("status").innerHTML="<li>Chưa đọc được trạng thái cầu nối.</li>"});
</script></body></html>`;
