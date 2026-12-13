# ปล่อยเวอร์ชันใหม่อย่างปลอดภัย (staging → production)

ร้านมี 2 ระบบที่แยกกันเด็ดขาด ใช้โค้ดชุดเดียวกัน:

| | ระบบจริง (production) | ระบบทดสอบ (staging) |
|---|---|---|
| หน้าเว็บ | https://napatchomchuen.github.io/POS_MultiStore_v2/ | https://napatchomchuen.github.io/POS_MultiStore_staging/ |
| Git | branch `main` → repo `POS_MultiStore_v2` | branch `staging` → repo `POS_MultiStore_staging` (remote `staging`) |
| Apps Script | โปรเจกต์ **POS v2** | โปรเจกต์ **POS staging** |
| Google Sheet | POS_MultiStore_Database (จริง) | สำเนา "POS_MultiStore_Database (staging)" |
| LineJs | โพสต์จริง | ไม่มี |
| สำรองข้อมูล / อีเมลแจ้งเตือน / Archive | มี | ไม่มี |

**ระบบป้องกันที่มีในโค้ด**
- `config.js` เลือก backend จาก URL ของหน้าเว็บ: เฉพาะ `/POS_MultiStore_v2/` เท่านั้นที่คุยกับระบบจริง ที่อื่นทั้งหมด (staging, localhost) คุยกับ staging
- `Code.gs` รู้ตัวเองจาก id ของโปรเจกต์ Apps Script: โปรเจกต์ไหนที่ไม่ใช่ POS v2 ต้องตั้ง `SS_ID` ใน Script Properties และ**ถ้าตั้งเป็น Sheet จริงจะไม่ยอมทำงาน**
- หน้า staging มีแถบสีส้ม "ระบบทดสอบ (STAGING)" ด้านล่างจอ และชื่อแท็บขึ้นต้นด้วย [ทดสอบ]

## ขั้นตอนทุกครั้ง

### 1. ทำงานบน staging
```bash
git checkout staging
# ... แก้โค้ด ...
node tests/test_code.js            # ต้องผ่านทุกข้อ
git commit -am "..."
git push staging staging:main      # หน้าเว็บ staging อัปเดตใน ~1 นาที
git push origin staging            # เก็บ branch ไว้ใน repo หลักด้วย
```
ถ้าแก้ `Code.gs` ให้โหลดเข้าโปรเจกต์ **POS staging** (ดูหัวข้อ "โหลด Code.gs เข้า Apps Script") แล้ว deploy เวอร์ชันใหม่ของ staging
ทุกครั้งที่แก้หน้าเว็บ ต้อง bump `CACHE_NAME` ใน `sw.js`

### 2. เจ้าของร้านลองบนมือถือด้วยลิงก์ staging แล้วอนุมัติ

### 3. ปล่อยขึ้นระบบจริง
```bash
node tests/test_code.js
git checkout main
git merge --no-ff staging -m "Release: ..."
git tag release-YYYY-MM-DD
git push origin main --tags        # หน้าเว็บจริงอัปเดต มือถือทุกเครื่องรีโหลดเอง
```
ถ้า `Code.gs` เปลี่ยน ให้โหลดเข้าโปรเจกต์ **POS v2** แล้ว **Deploy › Manage deployments › ✏️ › Version: New version › Deploy** (URL ไม่เปลี่ยน)
ถ้าเวอร์ชันนี้ต้องเพิ่มคอลัมน์หรือแท็บ ให้รัน `setupV2` ในโปรเจกต์ POS v2 หนึ่งครั้ง (เพิ่มอย่างเดียว ไม่ลบข้อมูล)

### 4. ถ้ามีปัญหาหลังปล่อย: ย้อนกลับ
- **Backend:** POS v2 › Deploy › Manage deployments › ✏️ › Version: เลือก**เวอร์ชันก่อนหน้า** › Deploy (ใช้เวลาประมาณ 1 นาที ไม่มีข้อมูลหาย)
- **หน้าเว็บ:** `git revert -m 1 <commit ที่ merge>` แล้ว `git push origin main`
- อย่าลืม bump `CACHE_NAME` ด้วย ถ้าย้อนด้วยการแก้มือแทน revert

## กฎของ Google Sheet (ให้ 2 เวอร์ชันใช้ข้อมูลเดียวกันได้)
- เพิ่มคอลัมน์หรือแท็บได้ **ห้ามลบหรือเปลี่ยนชื่อ**ของเดิม
- โค้ดอ่าน-เขียนตามชื่อหัวคอลัมน์เสมอ ไม่อิงตำแหน่ง
- คอลัมน์ใหม่ใน `ORDERS_HEADERS` ต้องเพิ่มใน `setupV2` ด้วย เพื่อให้แท็บเดิมได้คอลัมน์ใหม่

## รีเฟรชข้อมูล staging ให้ใกล้ของจริง
1. ทำสำเนา Sheet จริงใหม่ (ไฟล์ › ทำสำเนา)
2. ใส่ id ใหม่ใน POS staging › Project Settings › Script Properties › `SS_ID`
3. รัน `setupV2` ในโปรเจกต์ POS staging
4. ลบสำเนาเก่าทิ้งได้

## โหลด Code.gs เข้า Apps Script
Apps Script editor ไม่ยอมให้วางไฟล์จากเครื่องโดยตรง วิธีที่ใช้คือ push ขึ้น GitHub ก่อน แล้วในหน้า editor ให้รันใน console:
```js
const code = await fetch('https://raw.githubusercontent.com/NapatChomchuen/POS_MultiStore_v2/<commit>/Code.gs').then(r => r.text());
monaco.editor.getModels()[0].setValue(code.replace(/\r\n/g, '\n'));
```
แล้วกด Ctrl+S

## แท็บเล็ตหน้าร้าน (Store device) + PIN เจ้าของร้าน
- จอกว้างแนวนอน (≥1000px เช่น Dell Venue 11 Pro) จะได้หน้าแบบ POS: เมนูซ้ายค้างไว้, แท็บยี่ห้อ, การ์ดสินค้า, บิลด้านขวา มือถือหน้าตาเหมือนเดิม
- ตั้งค่าแท็บเล็ต: เปิดแอปบนแท็บเล็ตครั้งแรก (ลงทะเบียนเป็น Staff) แล้วพิมพ์ `Store` ในช่อง permission ของแถวนั้นในชีต Users
- เครื่อง Store ต้องเลือกคนส่งทุกออเดอร์ (ปุ่มรายชื่อจาก Users ที่ไม่ใช่ Store)
- PIN: ใส่ตัวเลข 4–6 หลักในชีต Settings แถว `owner_pin` (เซิร์ฟเวอร์ตรวจ PIN, ไม่ส่ง PIN ไปที่เครื่อง)
  ใส่ถูก = ปลดล็อก 5 นาทีแล้วล็อกเอง (Dashboard, ค่าส่งของทุกคน, จ่ายแล้ว/รีเซ็ต); ผิด 5 ครั้ง = ล็อก 5 นาที
- หมวดสินค้า: ว่าง = เดาจากชื่อ (Ammarit/Crystal/Singha/All Spring), หรือพิมพ์เองในคอลัมน์ Inventory `category`
