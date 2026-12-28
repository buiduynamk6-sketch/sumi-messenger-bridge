// Khu web riêng chủ quán tại /owner trên cầu nối: ở nhà xem báo cáo kết ca
// POS LAN đẩy lên. Không link trên web khách, noindex, đăng nhập bằng mã
// riêng chủ quán mới xem được. Trang tự chứa, không thư viện ngoài.
export const OWNER_PAGE_HTML = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<title>炭 SUMI — Khu riêng chủ quán</title>
<style>
  :root{--bg:#0d0b09;--card:#1a1510;--line:#3a2f22;--text:#f3ead9;--muted:#b8a888;--gold:#c8a15a}
  *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
  header{border-bottom:1px solid var(--line);padding:16px}
  header .brand{font-size:20px;letter-spacing:.35em;color:var(--gold);font-weight:700}
  header .sub{color:var(--muted);font-size:13px;margin-top:2px}
  main{max-width:760px;margin:0 auto;padding:16px 14px 60px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin-bottom:12px}
  label{display:block;font-size:13px;color:var(--muted);margin-bottom:6px}
  input{width:100%;background:#0d0b09;border:1px solid var(--line);color:var(--text);border-radius:10px;padding:13px;font-size:16px}
  button{background:var(--gold);color:#171106;border:0;border-radius:11px;padding:13px 18px;font-size:15px;font-weight:750;cursor:pointer}
  button.ghost{background:none;border:1px solid var(--gold);color:var(--gold)}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
  .stat{background:#120e0a;border:1px solid var(--line);border-radius:12px;padding:12px}
  .stat .v{font-size:20px;font-weight:750;color:var(--gold)}
  .stat .k{color:var(--muted);font-size:12px;margin-top:2px}
  h2{font-size:16px;color:var(--gold);margin:22px 0 8px}
  table{width:100%;border-collapse:collapse;font-size:14px}
  td,th{padding:7px 6px;border-bottom:1px solid var(--line);text-align:left}
  td.r,th.r{text-align:right}
  .muted{color:var(--muted);font-size:13px}
  .day{cursor:pointer}.day:hover{border-color:var(--gold)}
  .row{display:flex;justify-content:space-between;gap:10px;align-items:center}
</style>
</head>
<body>
<header><div class="brand">炭 SUMI</div><div class="sub">Khu riêng chủ quán — báo cáo kết ca, không công khai</div></header>
<main id="main"></main>
<script>
const fmt=(n)=>Number(n||0).toLocaleString("vi-VN")+"đ";
const esc=(s)=>String(s??"").replace(/[&<>"']/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
let token=sessionStorage.getItem("sumi-owner-token")||"";
const main=document.getElementById("main");

function loginView(msg){
  main.innerHTML='<div class="card"><label for="code">Mã riêng chủ quán</label>'+
  '<input id="code" type="password" autocomplete="current-password" placeholder="Nhập mã riêng">'+
  '<p class="muted">'+esc(msg||"Chỉ Chủ quán và Vợ chủ quán xem được báo cáo kết ca.")+'</p>'+
  '<button id="go">Vào xem báo cáo</button></div>';
  document.getElementById("go").onclick=async()=>{
    const code=document.getElementById("code").value;
    try{
      const r=await fetch("/owner/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code})});
      const j=await r.json().catch(()=>({}));
      if(!r.ok){loginView(j.error==="rate_limited"?"Thử nhiều lần quá, chờ ít phút rồi nhập lại.":j.error==="owner_code_not_set"?"Khu chủ quán chưa đặt mã riêng trên máy chủ. Đặt mã rồi quay lại nhé.":"Mã chưa đúng, nhập lại nhé.");return}
      token=j.token;sessionStorage.setItem("sumi-owner-token",token);listView();
    }catch{loginView("Chưa nối được máy chủ, thử lại nhé.")}
  };
}
async function api(path){
  const r=await fetch(path,{headers:{authorization:"Bearer "+token}});
  if(r.status===401){token="";sessionStorage.removeItem("sumi-owner-token");loginView("Phiên đã hết, nhập mã lại nhé.");throw new Error("401")}
  if(!r.ok)throw new Error(String(r.status));
  return r.json();
}
async function listView(){
  main.innerHTML='<p class="muted">Đang tải lịch sử kết ca…</p>';
  try{
    const j=await api("/owner/reports");
    if(!j.reports.length){main.innerHTML='<div class="card">Chưa có báo cáo kết ca nào được đẩy lên. Kết ca trong app POS tại quán, báo cáo sẽ hiện ở đây.</div>';return}
    main.innerHTML="<h2>Lịch sử kết ca</h2>"+j.reports.map((r)=>
      '<div class="card day" data-id="'+esc(r.reportId)+'"><div class="row"><b>'+esc(r.bizDate)+(r.shiftLabel?" · "+esc(r.shiftLabel):"")+'</b><span>'+fmt(r.summary.revenue)+'</span></div>'+
      '<div class="muted">'+r.summary.invoiceCount+' hóa đơn · '+r.summary.guestCount+' lượt khách · kết ca bởi '+esc(r.closedBy||"—")+'</div></div>'
    ).join("")+'<button class="ghost" id="out">Đăng xuất</button>';
    main.querySelectorAll(".day").forEach((el)=>el.onclick=()=>detailView(el.dataset.id));
    document.getElementById("out").onclick=()=>{token="";sessionStorage.removeItem("sumi-owner-token");loginView()};
  }catch(e){if(e.message!=="401")main.innerHTML='<div class="card">Chưa tải được báo cáo, thử lại nhé.</div>'}
}
function stat(k,v){return '<div class="stat"><div class="v">'+v+'</div><div class="k">'+k+'</div></div>'}
async function detailView(id){
  main.innerHTML='<p class="muted">Đang tải báo cáo…</p>';
  try{
    const r=(await api("/owner/reports/"+encodeURIComponent(id))).report;
    const s=r.summary;
    let h='<button class="ghost" id="back">← Lịch sử</button>';
    h+="<h2>Kết ca "+esc(r.bizDate)+(r.shiftLabel?" · "+esc(r.shiftLabel):"")+"</h2>";
    h+='<p class="muted">Kết ca bởi '+esc(r.closedBy||"—")+(r.closedAt?" lúc "+esc(new Date(r.closedAt).toLocaleString("vi-VN")):"")+"</p>";
    h+='<div class="grid">'+stat("Doanh thu",fmt(s.revenue))+stat("Hóa đơn",s.invoiceCount)+
      stat("Tiền mặt",fmt(s.cash))+stat("Chuyển khoản",fmt(s.transfer))+stat("Thẻ",fmt(s.card))+
      stat("Hủy thanh toán",s.voidCount+" · "+fmt(s.voidAmount))+stat("Hoàn tiền",s.refundCount+" · "+fmt(s.refundAmount))+
      stat("Lượt khách",s.guestCount)+stat("Lượt bàn",s.tableTurns)+
      stat("Điểm cộng / đổi",s.pointsEarned+" / "+s.pointsRedeemed)+"</div>";
    if(r.note)h+="<h2>Ghi chú kết ca</h2><div class='card'>"+esc(r.note)+"</div>";
    if(r.topItems.length)h+="<h2>Món bán chạy</h2><div class='card'><table><tr><th>Món</th><th class='r'>Phần</th><th class='r'>Tiền</th></tr>"+
      r.topItems.map((i)=>"<tr><td>"+esc(i.name)+"</td><td class='r'>"+i.qty+"</td><td class='r'>"+fmt(i.amount)+"</td></tr>").join("")+"</table></div>";
    h+="<h2>Đặt bàn</h2><div class='card'>Tổng "+r.reservations.total+" · Đã xác nhận "+r.reservations.confirmed+
      " · Hủy "+r.reservations.cancelled+" · Không tới "+r.reservations.noShow+"</div>";
    if(r.inventory.soldOut.length||r.inventory.lowStock.length){
      h+="<h2>Tồn kho / hết món</h2><div class='card'>"+
        (r.inventory.soldOut.length?"<div>Hết món: "+r.inventory.soldOut.map(esc).join(", ")+"</div>":"")+
        r.inventory.lowStock.map((i)=>"<div>Sắp hết: "+esc(i.name)+" — còn "+i.qty+" "+esc(i.unit)+"</div>").join("")+"</div>";
    }
    if(r.staff.length)h+="<h2>Ca / giờ công</h2><div class='card'><table><tr><th>Nhân viên</th><th class='r'>Ca</th><th class='r'>Giờ</th></tr>"+
      r.staff.map((i)=>"<tr><td>"+esc(i.name)+"</td><td class='r'>"+i.shifts+"</td><td class='r'>"+i.hours+"</td></tr>").join("")+"</table></div>";
    if(r.invoices.length)h+="<h2>Hóa đơn trong ngày</h2><div class='card'><table><tr><th>Mã</th><th>Bàn</th><th>Thanh toán</th><th class='r'>Tổng</th></tr>"+
      r.invoices.map((i)=>"<tr><td>"+esc(i.code)+"</td><td>"+esc((i.tableNames||[]).join(" + "))+"</td><td>"+esc(i.paymentMethod)+(i.status&&i.status!=="paid"?" · "+esc(i.status):"")+"</td><td class='r'>"+fmt(i.total)+"</td></tr>").join("")+"</table></div>";
    main.innerHTML=h;
    document.getElementById("back").onclick=listView;
  }catch(e){if(e.message!=="401")main.innerHTML='<div class="card">Chưa tải được báo cáo này.</div>'}
}
if(token)listView();else loginView();
</script>
</body>
</html>`;
