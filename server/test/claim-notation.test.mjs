import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { finalizeGroundedAnswer } from "../rag/grounded-answer-finalizer.js";
import { claimNumbersAppearInEvidence } from "../rag/self-check/claim-judge.js";
import { evaluateClaimSupport } from "../rag/self-check/evaluate.js";
import { getBlockingClaims } from "../rag/self-check/gaps.js";
import { writeOneWay } from "../rag/self-check/notation.js";

// A right answer was refused for "5 percent" where the source has "5%", for "8 a.m." and "8 AM", for a
// "Specifically," before the statement. Beside what is the same stands what only looks like it: the first is
// delivered, the second is not.

const FLAGS = ["RAG_CLAIM_JUDGE", "RAG_CLAIM_SOURCE_INHERITANCE"];
const saved = FLAGS.map((name) => process.env[name]);

before(() => {
  process.env.RAG_CLAIM_JUDGE = "off";
  process.env.RAG_CLAIM_SOURCE_INHERITANCE = "true";
});

after(() => {
  FLAGS.forEach((name, index) => {
    if (saved[index] === undefined) delete process.env[name];
    else process.env[name] = saved[index];
  });
});

// Whether the answer is delivered as it is. Checked twice: the server also cites the
// beginning of the text on one line.
const isDelivered = (answerText, ...sources) => {
  const [text, textWithExcerpt] = [
    (source) => ({ evidenceText: source }),
    (source) => ({ evidenceText: source, excerpt: source.replace(/\s+/g, " ").slice(0, 220) }),
  ].map((cite) => {
    const citations = sources.map((source, index) => ({
      rank: index + 1,
      docId: `doc-${index + 1}`,
      fileName: `report-${index + 1}.pdf`,
      pageNumber: 1,
      ...cite(source),
    }));
    const claimSupport = evaluateClaimSupport({ answerText, citations });

    return claimSupport.checked && getBlockingClaims(claimSupport.claims).length === 0
      ? finalizeGroundedAnswer({ answerText, citations, claimSupport }).text
      : null;
  });

  assert.equal(textWithExcerpt, text, `${answerText} <- ${sources}`);
  assert.ok(text === null || text === answerText, `${answerText} -> ${text}`);
  return text !== null;
};
const cite = (statement) => statement.replace(/([.。])$/, " [Source 1]$1");
const check = (statement, source, expected) => assert.equal(isDelivered(cite(statement), source), expected, `${statement} <- ${source}`);
/** Each line: a source, statements it supports, statements it does not. */
const checkTable = (table) => {
  for (const [source, right, wrong] of table) {
    right.forEach((statement) => check(statement, source, true));
    wrong.forEach((statement) => check(statement, source, false));
  }
};

// Each row: a sentence, one thing in several notations, and what is not the same although it looks like it.
const NOTATIONS = [
  ["The fee is _.", ["5%", "**five** percent", "5 %", "5 percent", "5 per cent", "five percent", "5 pct", "$5\\%$", "5.0%", "five percent (5%)"], ["0.5%", "5 percentage points", "15%", "five percent (4%)", "€5"]],
  ["The fee is _.", ["$5,000,000", "$5 million", "$5m", "$5 mn", "5 million dollars", "five million dollars", "$5,000,000.00", "five million dollars ($5,000,000)"], ["$5 billion", "€5 million", "$500,000", "5 million Canadian dollars", "-$5 million"]],
  ["The fee is _.", ["US$500", "USD 500", "500 USD", "500 U.S. dollars", "five hundred US dollars"], ["500 euros", "US$5,000"]],
  ["The fee is _.", ["€20,000", "EUR 20k", "EUR20,000", "20 000 euros", "20 thousand euros", "€20 000"], ["£20,000", "€200,000"]],
  ["The fee is _.", ["$1,000,000", "a million dollars", "one million dollars"], ["a billion dollars"]],
  ["The fee is _.", ["€500,000", "half a million euros", "0.5 million euros"], ["a million euros", "€50,000"]],
  ["The fee is _.", ["5 euros less", "five euros less"], ["5 euros", "€5", "five euros", "5 euros more"]],
  ["The deposit is _, payable in May.", ["$2,000", "2,000 dollars", "two thousand dollars"], ["$200", "$2,500", "2,000 euros"]],
  ["A fee of _ applies to late returns.", ["€500", "500 euros"], ["€5,000", "500 dollars"]],
  ["The set has _.", ["10,000 images", "10k images", "ten thousand images"], ["100k images", "10 images"]],
  ["The region has _ inhabitants.", ["2 million to 3 million", "2 to 3 million", "2–3 million"], ["2 to 3", "2 million", "2 to 3,000,000"]],
  ["The region has between _ inhabitants.", ["200 and 300", "two and three hundred"], ["2 and 300"]],
  ["The region has between _ inhabitants.", ["2 million and 3 million", "2 and 3 million"], ["2 million and 4 million"]],
  ["The fee is _.", ["£2 billion", "GBP 2bn", "£2,000,000,000", "2 billion pounds sterling"], ["£2 million", "$2 billion"]],
  ["The fee is _.", ["500 euros", "€500", "€ 500"], ["$ 500", "€ 5000"]],
  ["The fee is _.", ["3 to 5 thousand euros", "€3,000 to €5,000", "three to five thousand euros", "€3 to €5 thousand"], ["€5,000", "€3,000 to €6,000"]],
  ["The fine is _.", ["between €50,000 and €100,000", "€50,000 to €100,000", "between fifty and one hundred thousand euros"], ["€50 to €100,000", "between fifty euros and one hundred thousand euros"]],
  ["The fee is _.", ["between $2,000 and $5,000", "between two thousand and five thousand dollars"], ["$7,000", "between $2 and $5,000"]],
  ["The salary is _.", ["€40,000 to €50,000", "€40-50k", "€40k-50k", "€40k to €50k"], ["€40 to €50,000", "€40-50m"]],
  ["The fee is _.", ["5 to 7 euros", "5-7 euros", "€5-7", "€5–€7", "five to seven euros"], ["€7", "5 to 8 euros", "€5 - 7 days"]],
  ["费用为_。", ["50万元", "¥500,000", "人民币50万元", "RMB 500,000", "伍拾万元整", "五十万元", "500,000元", "500,000 yuan", "人民币伍拾万元整（¥500,000.00）", "人民币（大写）伍拾万元整（小写：¥500,000.00）"], ["$500000", "5万元", "500万元", "几十万元"]],
  ["押金为_，于签约时支付。", ["¥50,000", "50,000元", "5万元", "人民币50,000元"], ["¥500,000", "5,000元"]],
  ["工资为_。", ["12,000元", "1万2千元", "1.2万元", "1万2000元", "一万二千元"], ["1万2元", "2000元"]],
  ["罚款为_。", ["5000元至1万元", "5000至1万元"], ["5000元至10万元", "500至1万元"]],
  ["押金为_。", ["5万元", "5万元人民币", "RMB5万元"], ["5元人民币", "5万美元"]],
  ["Revenue was _.", ["RMB 5.2 billion", "RMB5.2 billion", "5.2 billion yuan"], ["RMB 5.2 million", "$5.2 billion"]],
  ["The set has _.", ["100,000 to 200,000 rows", "100k-200k rows", "100k to 200k rows"], ["100 to 200 rows", "100k-300k rows"]],
  ["注册资本为_。", ["1.5亿元", "一亿五千万元", "1亿5000万元", "壹亿伍仟万元整", "150,000,000元"], ["1亿元", "5000万元"]],
  ["费用为_。", ["3千万元", "3000万元", "三千万元", "30,000,000元"], ["300,000,000元", "30万元"]],
  ["费用为_。", ["3万元至5万元", "三至五万元", "3-5万元", "3万-5万元", "30,000元至50,000元"], ["3至50000元", "3万元至6万元", "3至5元"]],
  ["费用为_。", ["三至五千元", "3至5千元", "3000元至5000元", "三千至五千元"], ["3至5000元", "3元至5000元"]],
  ["费用为_。", ["三百万至五百万元", "三到五百万元", "三百至五百万元", "300-500万元"], ["300至5000000元", "3万元至500万元"]],
  ["费用为_。", ["五十至二百万元", "50万元至200万元", "50-200万元"], ["50元至200万元", "五十元至二百万元"]],
  ["违法者处_的罚款。", ["五千元以上五万元以下", "5000元以上5万元以下"], ["五千元以上十万元以下", "五万元以下"]],
  ["合同总价为人民币_。", ["壹拾万圆整", "壹拾万元整", "10万元"], ["1万元"]],
  ["投资额为_。", ["三点五亿元", "3.5亿元"], ["3亿元"]],
  ["费用为_。", ["三百至五千元", "300元至5000元"], ["3000元至5000元", "300元至500元"]],
  ["参数量为_。", ["七十亿", "70亿"], ["八十亿"]],
  ["模型有_参数。", ["七十亿个", "70亿个", "7,000,000,000个"], ["八十亿个", "70个"]],
  ["公司有_员工。", ["5千名", "5000名", "五千名"], ["5100名", "500名"]],
  ["公司有_员工。", ["三十多名", "30多名"], ["四十多名", "13多名"]],
  ["公司有_员工。", ["十多万名", "10多万名"], ["1万名", "10000名"]],
  ["销售额为_。", ["2万亿元", "两万亿元"], ["2亿元", "20万元"]],
  ["甲方执_合同。", ["陆份", "6份", "六份"], ["16份", "5份"]],
  ["该地区有_名居民。", ["20万至30万", "20至30万"], ["20至30", "20万"]],
  ["费用为_。", ["100元至200元", "100-200元", "100至200元", "100~200元"], ["100元", "200元", "100元至300元"]],
  ["违约金为_。", ["百分之五", "5%", "百分之五（5%）"], ["百分之六", "50%", "5元"]],
  ["滞纳金为每日_。", ["千分之五", "5‰", "0.5%"], ["5%", "万分之五", "0.05%"]],
  ["折扣率为_。", ["5%至10%", "5～10%", "5-10%"], ["5%至15%", "约10%"]],
  ["The rate is _.", ["80% to 85%", "80% – 85%", "80 to 85%", "80-85%", "80–85 percent", "between 80% and 85%"], ["80 to 85", "80% to 95%", "85%"]],
  ["The delivery takes _.", ["5 to 7 days", "5-7 days", "5–7 days", "5~7 days"], ["5 to 8 days", "57 days"]],
  ["The trial lasts _.", ["between 30 and 60 days", "between thirty and sixty days"], ["between 30 and 90 days", "90 days"]],
  ["The loan runs _.", ["from 2019 to 2021", "from 2019–2021", "from 2019-2021"], ["from 2019 to 2022"]],
  ["The rent is _.", ["€5 per month", "€5 a month", "€5 each month", "5 euros/month", "€5 every month"], ["€5 per year", "€5 a month after the delivery", "€5 months"]],
  ["Apples cost _.", ["€5 per kilogram", "€5/kg", "5 euros per kg"], ["€5 per gram", "€5 per person"]],
  ["The car drives _.", ["100 kilometers per hour", "100 km/h", "100 km per hour"], ["100 km per day", "100 m/h"]],
  ["The dose is _.", ["5 mg per day", "5 mg/day", "5 mg a day", "5 milligrams per day"], ["5 mg per week", "5 g per day"]],
  ["The annotators were paid _.", ["$15 per hour", "$15 an hour", "$15/hour"], ["$15 per day", "$15 an hour late"]],
  ["The rate is _.", ["5% per year", "5% per annum", "5% a year"], ["5% per month"]],
  ["The rate is _.", ["5% p.a.", "5% per year"], ["6% p.a."]],
  ["The contract ends on _.", ["5 March 2024", "March 5, 2024", "5th of March, 2024", "Mar. 5, 2024", "2024-03-05", "2024/3/5"], ["3 May 2024", "2024-05-03", "March 15, 2024", "05/03/2024"]],
  ["The contract ends on _.", ["13/01/2024", "01/13/2024", "13.1.2024", "January 13, 2024"], ["13/02/2024"]],
  ["The contract ends on _ next year.", ["March 5", "Mar. 5", "March 5th", "5 March", "5th of March"], ["May 3", "March 15"]],
  ["The sale runs from _.", ["March 5 to April 7", "March 5 – April 7", "March 5-April 7", "5 March to 7 April", "5 March–7 April"], ["March 5 to April 17"]],
  ["On March 5, _ people came.", ["2,000", "two thousand"], ["200"]],
  ["The sale runs from _.", ["March 10 to April 15", "March 10 to 15 April"], ["March 10 to March 15"]],
  ["The report covers _.", ["March 2024", "Mar 2024", "Mar. 2024"], ["May 2024", "March 2023"]],
  ["The exhibition runs from _ next year.", ["May 5 to June 7", "May 5 to 7 June"], ["June 5 to June 7", "5 to 7 June"]],
  ["The conference takes place from _.", ["5 to 7 March 2024", "5-7 March 2024", "March 5-7, 2024", "March 5, 2024 to March 7, 2024"], ["5 to 8 March 2024", "7 March 2024", "5-7 May 2024"]],
  ["租期为_。", ["2024年3月5日至2025年3月4日", "2024年3月5日-2025年3月4日", "2024-03-05至2025-03-04"], ["2024年3月5日至2025年4月3日"]],
  ["会议在_举行。", ["3月5日", "03月05日", " 3 月 5 日"], ["5月3日", "3月15日"]],
  ["合同有效期为_。", ["3年2个月", " 3 年 2 个月"], ["2年3个月"]],
  ["合同自_起生效。", ["2024-03-05", "二〇二四年三月五日"], ["2024年5月3日"]],
  ["展览于_举行。", ["3月5日至4月7日", "3月5日-4月7日"], ["3月5日至5月7日"]],
  ["展览于_举行。", ["3月5日至3月7日", "3月5日至7日", "3月5日-7日", "3月5-7日"], ["3月5日至8日", "4月5日至7日"]],
  ["投标于_截止。", ["2024年3月5日17:00", "2024年3月5日17时", "2024-03-05 17:00", "2024年3月5日下午5点"], ["2024年3月5日15:00", "2024年3月6日17:00"]],
  ["会议于_开始。", ["2024年3月5日晚8点", "2024年3月5日20:00"], ["2024年3月5日早8点"]],
  ["合同自_起生效。", ["2024年3月5日", "2024-03-05", "二〇二四年三月五日", "2024年03月05日"], ["2024年5月3日"]],
  ["The office opens at _.", ["8 a.m.", "8 AM", "8am", "8:00 am", "8.00 a.m."], ["8 p.m.", "8:30 a.m.", "20:00"]],
  ["The office closes at _.", ["5:30 p.m.", "5:30 PM", "17:30"], ["5:30 a.m.", "7:30", "5 p.m."]],
  ["The office closes at _.", ["5 p.m.", "17:00 hrs", "17:00 hours"], ["5 a.m.", "15:00 hrs"]],
  ["The office is open _.", ["between 5 p.m. and 8 p.m.", "between 5 and 8 p.m."], ["between 5 a.m. and 8 p.m."]],
  ["The office is open from _.", ["9 a.m. to 5 p.m.", "9 a.m.-5 p.m.", "9:00 to 17:00", "9 AM - 5 PM", "9am–5pm"], ["9 p.m. to 5 a.m.", "9 a.m. to 6 p.m."]],
  ["The office is open from _.", ["5 p.m. to 8 p.m.", "5 to 8 p.m.", "5-8 pm", "17:00 to 20:00"], ["5 a.m. to 8 p.m.", "8 p.m."]],
  ["会议在_开始。", ["15:30", "15时30分", "下午3点30分", "15点半"], ["3:30", "15:00"]],
  ["会议在_开始。", ["15:15", " 15 点 15 分", "15点15分"], ["15:50", "15点"]],
  ["会议在_开始。", ["9:30", "09:30", "09时30分", "9点30分"], ["9:00", "10:30"]],
  ["会议在_开始。", ["下午3点半", "下午3:30", "15:30"], ["上午3:30", "下午4:30"]],
  ["会议在_开始。", ["晚上8点", "晚8点", "20:00"], ["早上8点", "上午8:00"]],
  ["会议在_开始。", ["下午三点", "下午3点", "15:00"], ["上午三点", "下午四点"]],
  ["会议在_开始。", ["上午九时三十分", "上午9:30", "上午9点半"], ["上午9:00"]],
  ["会议在_开始。", ["下午三点一刻", "下午3点15分", "15:15"], ["下午3点", "下午3点45分"]],
  ["参观时间为_。", ["9:00至17:00", "9时至17时", "9-17点", "上午9点至下午5点"], ["9时至18时"]],
  ["门诊时间为_。", ["上午9:00-12:00，下午2:00-5:00", "上午9:00至12:00，下午2:00至5:00"], ["上午9:00-12:00，下午3:00-5:00"]],
  ["门诊时间为_。", ["下午2:00至5:00", "下午2点到下午5点", "下午2-5点", "14:00-17:00"], ["上午2:00至5:00", "14:00-18:00"]],
  ["营业时间为_。", ["周一至周五", "周一到周五", "星期一至星期五"], ["周一至周六"]],
  ["The office is open _.", ["Monday to Friday", "Mon-Fri", "Mon. – Fri.", "Monday through Friday", "Mondays to Fridays"], ["Mon-Sat", "Tuesday to Friday"]],
  ["营业时间为周一至周五_。", ["9:00-17:30", "上午9:00至下午5:30"], ["9:00-18:30"]],
  ["The parcel weighs _.", ["5 kg", "5kg", "5 kilograms", "5 kilos"], ["5 g", "5 mg", "5 km"]],
  ["The room measures _.", ["20 m²", "20 m2", "20 sqm", "20 square metres"], ["20 metres", "20 cm"]],
  ["The corridor measures _.", ["5 metres", "5 meters", "5 m", "5m"], ["5 mm", "5 miles", "5 minutes"]],
  ["The rent is _.", ["€20 per m²", "20 euros per square metre"], ["€20 per month"]],
  ["The parcel weighs _.", ["5 to 10 kilograms", "5-10 kg", "5 kg to 10 kg", "5kg~10kg"], ["5 to 10 g", "10 kg"]],
  ["The dose is _.", ["5 milligrams", "5 mg"], ["5 g", "5 ml"]],
  ["The dose is _.", ["5 grams", "5 g", "5g"], ["5 kg", "5G"]],
  ["The dose is _.", ["5 millilitres", "5 ml"], ["5 mm", "5 litres"]],
  ["The tank holds _.", ["20 litres", "20 L", "20 l"], ["20 ml", "20 m"]],
  ["水箱容量为_。", ["20升", "20L"], ["20毫升"]],
  ["水泵流量为_。", ["20升/分钟", "20L/min"], ["20毫升/分钟", "20升/天"]],
  ["The limit is _.", ["10 micrograms per litre", "10 µg/L", "10 mcg per liter"], ["10 mg/L", "10 µg/ml"]],
  ["该路段限速_。", ["50公里/小时", "50 km/h"], ["50公里/天", "50 m/h"]],
  ["该药_服用3次。", ["每天", "每日"], ["每周"]],
  ["The bolt measures _.", ["5 millimetres", "5 mm"], ["5 cm"]],
  ["The bolt measures _.", ["5 centimeters", "5 cm"], ["5 mm"]],
  ["The device needs _.", ["5 volts", "5 V", "5V"], ["5 watts"]],
  ["The device needs _.", ["5 kilowatts", "5 kW"], ["5 kWh", "5 W"]],
  ["The device needs _.", ["500 watts", "500 W", "500W"], ["500 V", "500 kW"]],
  ["The device needs _.", ["5 kilowatt-hours", "5 kWh"], ["5 kW"]],
  ["The clock runs at _.", ["5 gigahertz", "5 GHz", "5GHz"], ["5 GB"]],
  ["The battery holds _.", ["5000 mAh", "5000mAh"], ["500 mAh"]],
  ["The room is heated to _.", ["20 °C", "20°C", "20 degrees Celsius"], ["30 °C", "20%"]],
  ["The support is available _.", ["24 hours a day", "24h a day", "24 h/day"], ["24 days"]],
  ["The run takes _.", ["30 milliseconds", "30 ms"], ["30 seconds", "30 minutes"]],
  ["The run takes _.", ["30 seconds", "30 s", "30 sec."], ["30 ms", "30 hours"]],
  ["The contract runs for _.", ["3 years", "36 months", "three years", "thirty-six (36) months"], ["3 months", "36 years", "30 months", "3.6 years"]],
  ["The contract runs for _.", ["2 to 3 years", "24 to 36 months", "two to three years"], ["2 to 36 months", "3 years"]],
  ["The buyer signs a _ contract for 5 cars.", ["3-year", "36-month", "three-year"], ["3-month"]],
  ["The notice period is _.", ["2 weeks", "14 days", "two weeks"], ["2 days", "14 weeks", "14 working days"]],
  ["The meeting lasts _.", ["1.5 hours", "90 minutes", "90 min"], ["1.5 minutes", "90 hours"]],
  ["The meeting lasts _.", ["half an hour", "30 minutes"], ["half a year", "3 minutes"]],
  ["The trial lasts _.", ["half a year", "6 months"], ["half a month", "6 years"]],
  ["The notice period is _.", ["a month", "one month", "1 month"], ["two months", "one year"]],
  ["The meeting lasts _.", ["an hour", "one hour", "1 hour"], ["one day", "two hours"]],
  ["The test takes _.", ["5 minutes", "5 min", "5 mins"], ["5 seconds", "5 hours", "5 ms"]],
  ["The test takes _.", ["5 minutes 30 seconds", "5 min 30 sec"], ["5 min 3 sec", "30 sec"]],
  ["The disk holds _.", ["5 MB", "5 megabytes"], ["5 GB"]],
  ["The disk holds _.", ["5 TB", "5 terabytes"], ["5 GB"]],
  ["The disk holds _.", ["5 GB", "5GB", "5 gigabytes"], ["5 MB", "5 TB"]],
  ["路线长_。", ["二十千米", "20千米", "20公里"], ["21千米", "20米"]],
  ["路线长_。", ["3至5千米", "3-5公里"], ["3至5米"]],
  ["包裹重_。", ["5公斤", "5千克", "5kg"], ["5千米", "5克"]],
  ["包裹重_。", ["5至10公斤", "5-10公斤", "5kg～10kg"], ["5至10克", "10公斤"]],
  ["储存温度为_。", ["2至8℃", "2-8℃", "2～8 ℃", "2℃～8℃"], ["2至18℃"]],
  ["The notice period is _.", ["at least 30 days", "not less than 30 days", "no fewer than thirty (30) days", "a minimum of 30 days", "min. 30 days"], ["less than 30 days", "at most 30 days"]],
  ["_ members must attend.", ["At least 5", "5 or more", "Five or more"], ["At most 5"]],
  ["The notice period is _.", ["at most 30 days", "no more than 30 days", "up to 30 days", "not more than thirty (30) days", "a maximum of 30 days", "max. 30 days", "not exceeding 30 days"], ["more than 30 days", "at least 30 days"]],
  ["Phase 2 has _ patients.", ["~500", "about 500", "approximately 500"], ["~5,000", "at least 500"]],
  ["The trial takes _.", ["approximately 5 days", "approx. 5 days", "about 5 days", "~5 days"], ["at least 5 days"]],
  ["通知期_。", ["至少30天", "不少于30天", "不低于三十天", "为30天以上"], ["少于30天", "最多30天"]],
  ["押金_2个月租金。", ["不得超过", "最多为", "最多"], ["至少为", "超过"]],
  ["通知期_。", ["最多30天", "不超过30天", "不得超过30天", "至多三十天", "不得超过30日"], ["超过30天", "至少30天"]],
  ["合同期限为_。", ["3年", "36个月", "三年", "三十六个月"], ["3个月", "36年", "2023年"]],
  ["通知期为_。", ["2周", "14天", "两周", "两个星期"], ["2天", "14周"]],
  ["会议时长为_。", ["一个半小时", "1.5小时", "90分钟"], ["30分钟", "两个半小时"]],
  ["会议时长为_。", ["半小时", "半个小时", "30分钟"], ["3分钟", "半天"]],
  ["试用期为_。", ["半年", "6个月", "六个月"], ["半月", "6年"]],
  ["会议时长为_。", ["1.5小时", "90分钟", "1.5个小时"], ["1.5分钟"]],
  ["乙方应当在_付款。", ["30天内", "30日内", "三十日内", "三十（30）日内"], ["3月30日内", "13天内"]],
  ["乙方应当_付款。", ["提前30天", "提前30日"], ["提前3日", "30日"]],
  ["乙方_的，应当支付违约金。", ["逾期超过30天", "逾期超过30日"], ["逾期超过3日"]],
  ["The tenant _ smoke in the 5 rooms.", ["must not", "shall not", "is not allowed to", "is not permitted to", "is forbidden to"], ["must", "may"]],
  ["The tenant _ return the 5 keys.", ["must", "shall", "has to", "is required to", "is obliged to"], ["must not", "need not"]],
  ["The tenant _ return the 5 keys.", ["is not required to", "does not have to", "doesn't have to", "need not", "is not obliged to"], ["is required to"]],
  ["The tenant _ sublet the 2 rooms.", ["may", "is allowed to", "is permitted to"], ["must", "must not"]],
  ["The seller _ refuse the 5 items.", ["will not", "won't"], ["must"]],
  ["The seller _ refuse the 5 items.", ["cannot", "can't", "can not"], ["can"]],
  ["乙方_在10天内付款。", ["应当", "应", "必须", "须"], ["可以", "无需"]],
  ["公司_在10天内付款。", ["应当", "应", "必须", "须"], ["可以", "无需"]],
  ["公司对于投诉_在5天内答复。", ["应当", "应", "必须", "须"], ["可以", "无须"]],
  ["乙方_转租5间房。", ["不得", "不应", "不应当"], ["应当", "可以"]],
  ["考生_携带2支铅笔。", ["必须", "须", "应当"], ["可以"]],
  ["押金_在10天内支付。", ["必须", "须"], ["无须", "可以"]],
  ["业主_使用2个车位。", ["可以", "可"], ["不可"]],
  ["租金_每月5日前付清。", ["应于", "应当于"], ["可于"]],
  ["乙方_5000元租金。", ["应付清", "应当付清"], ["可以付清"]],
  ["乙方_转租5间房。", ["不得", "不可", "不可以"], ["可以", "应当"]],
  ["乙方应返还_。", ["5把钥匙", "五把钥匙", "5 把钥匙"], ["15把钥匙", "几把钥匙"]],
  ["违约责任见_。", ["第三条", "第3条", "第 3 条"], ["第五条", "第13条", "3条"]],
  ["费用见_。", ["第一季度报表", "第1季度报表"], ["第二季度报表"]],
  ["会议室在_。", ["三楼", "3楼"], ["四楼", "3号楼"]],
  ["公司租用_。", ["第二层", "第2层"], ["第三层", "两层"]],
  ["_甲方未在10天内付款，乙方有权解除合同。", ["如果", "如", "若", "倘若"], ["除非"]],
  ["乙方_转租2个房间。", ["可以", "可"], ["不得", "不可以"]],
  ["租金为_5000元。", ["每月", "每个月"], ["每年"]],
  ["The fee is due _ 5 March 2024.", ["no later than", "not later than"], ["later than"]],
  ["_ signed 5 contracts.", ["Smith and Jones", "Smith & Jones"], ["Smith and Miller"]],
  ["The fee covers 5 extras, _ all meals.", ["that is", "i.e."], ["not"]],
  ["Tasks _ parsing take 5 hours.", ["such as", "like"], ["unlike"]],
  ["The _ of the 5 rooms changed.", ["colour", "color"], ["cooler"]],
  ["The 5 _ were read.", ["organised data sets", "organized datasets"], ["organic datasets"]],
  ["The 5 _ are new.", ["labelled samples", "labeled samples"], ["label samples"]],
  ["The 5 _ are new.", ["programmes", "programs"], ["programmers"]],
  ["The 5 _ are new.", ["catalogues", "catalogs"], ["categories"]],
  ["The 5 _ are new.", ["centres", "centers"], ["cents"]],
  ["The 5 _ are new.", ["centred titles", "centered titles"], ["central titles"]],
  ["The 5 _ are new.", ["licences", "licenses"], ["lichens"]],
  ["The 5 _ are new.", ["grey cells", "gray cells"], ["great cells"]],
  ["The 5 _ are new.", ["judgements", "judgments"], ["judges"]],
  ["The 5 _ are new.", ["naïve baselines", "naive baselines"], ["native baselines"]],
  ["The 5 _ are new.", ["web sites", "websites"], ["sites"]],
  ["The 5 _ are new.", ["e-mails", "emails"], ["faxes"]],
  ["The 5 _ are new.", ["co-workers", "coworkers"], ["workers"]],
  ["The 5 _ are new.", ["tyres", "tires"], ["tiers"]],
  ["The 5 _ are new.", ["feed-forward layers", "feedforward layers"], ["forward layers"]],
  ["The buyer pays 5 _.", ["instalments", "installments"], ["installations"]],
  ["The 5 embeddings were _.", ["learned", "learnt"], ["lean"]],
  ["The fee covers 5 extras, _ breakfast.", ["for example", "e.g.", "e.g."], ["except"]],
  ["The 5 _ are new.", ["pre-trained models", "pretrained models"], ["trained cars"]],
];

test("a thing is the same in every notation, and nothing else is that looks like it", () => {
  for (const [sentence, same, others] of NOTATIONS) {
    // "at 8 a.m." ends the sentence with its own period.
    const say = (thing) => sentence.replace("_", () => thing).replace(/\.\.$/, ".");
    const texts = same.map(say);

    for (const text of texts) {
      texts.forEach((source) => check(text, source, true));
    }
    for (const text of others.map(say)) {
      check(text, texts[0], false);
      check(texts[0], text, false);
    }
  }
});

// "5 euros" is refused where the source has "5 euros less". No other notation of it is a way around that.
test("what is refused in the notation of the source is refused in every other one", () => {
  for (const [sentence, [first, ...rest]] of NOTATIONS) {
    for (const change of /\p{Script=Han}/u.test(sentence) ? ["几_", "_左右"] : ["_ less", "_ per person", "half of _", "between 2 and _"]) {
      const say = (thing) => sentence.replace("_", () => thing).replace(/\.\.$/, ".");
      const source = say(change.replace("_", () => first));

      if (!isDelivered(cite(say(first)), source)) {
        rest.forEach((thing) => check(say(thing), source, false));
      }
    }
  }
});

// From papers and contracts: figures and words that a rule could take for something else.
test("what is no other notation stays as it is", () => {
  for (const text of [
    "The first set has 20 separate tasks, 2 novelty terms and 8 amps.",
    "The award #N00014-18-1-2871 and the set FB15k-237 are named.",
    "The images of Flickr30K and WMT-18 are used by SONAR-1 with 3M masks.",
    "The box [-180,-90,180,90] and the sizes {3,15,100} are given.",
    "The stages 1stage and 2stage follow \\cite{smith} and v1.2.3K.",
    "The prices are $5 $10 $20, or 500 USD vendors.",
    "The tenant may 5 days later leave, and the 2nd notice follows.",
    "No. 1 is due on 01/02/2024, and the line is at 74 pm.",
    "The prices are $5$10 and $20, the sign € is used, and a tenant pays.",
    "The codes 20 0001, 5 0004, AUSD 500, XRMB 500, A5 RMB and 5 RMBS are given.",
    "The $5.005 code, version 5.00, a dose of 5.0 mg and the range €5-7,50 are given.",
    "The $5book, 5 millionaires, 2 to 3 millionaires and the A5 euros are named.",
    "The fee is S$5 million or HK$5 million, 5 and 7 million shares, and model A2 to 3 million users.",
    "Release 2.5 March, order March 5, 20245, code 12024-03-05, lot 13/01/20245 and version 1.13.01.2024 are out.",
    "Omar 5, 2024, Omar 5-7, Omar 5 and Omar 2024 meet the salmon to Friday guests.",
    "Item 5 - 2024-03-05 - closed, form 5-2019-2021 and form 2019-2021-3.",
    "At 17:00 he leaves, 5 to 8 pmol are used, and the clip 9:00:30 ends.",
    "The video of 1:17:30 starts at 9:00.",
    "The video of 17:30:20 starts at 9:00.",
    "The 5 games, 5 members, 5 hits, 5 songs and 5 visits, box A5-7 kg and grade A5-7%.",
    "The fee is 15% (5%), the sign percent, 5%-points and 5 percentage points, for 5 and 10 mg.",
    "The dose is between 5 and 10 mg.",
    "The shop opens on March 5 at noon, and he paid between $5 and €7.",
    "水位上升20，由20升至30，5月17日开会。",
    "Groups of 5 or more than 10 people, 5 or less than 3, on a per annum basis.",
    "The hours/days table, the 5 GB/sold and the $5/heavy label.",
    "The resource of the discourse, the analysis and the emphasis, the science of the sentence.",
    "The rolled and called forms totally changed, the league of colleagues.",
    "Mme Dupont programmed the greyhound agreement and the data settings of the chequered web sitemap.",
    "The rules of non-EU members, the e-bike and the co-owner.",
    "合同于2024年3月5日前终止，报名3月5日-见通知。",
    "救援队伍撤离大陆，收拾3间房，大陆份额和队伍元气，每人5圆桌，三圆模型。",
    "图3-2和表5-10见第3-502室，编号为9001-1-2，编号05和1005号，座位一至三百号，租赁3-5号楼。",
    "产量为两千五台，办公室在二层，适用统一条款，周一至五万达广场开放，报价1万2元，型号X5万和A3千元机。",
    "店铺最晚9:00关门，周末7:00至晚上开放，录像从下午3:30:20开始。",
    "上半年和下半年的半年度报告、半年报共3份，比例为三千分之五。",
    "下午三方会谈，公司提出五点建议，评分为3.5点。",
    "第3名以上，住户在3楼以上，人数最多为宜，每月5日内付款，当月的10日内发放。",
    "相应的供应商响应了回应，反应和对应关系适应了效应。",
    "应税收入和应纳税额，应缴款项和应退费用，应发工资和应计利息，为应对风险，企业应对风险的能力，一应俱全，应试者。",
    "购票须知和入住须知，押金毋须支付，无须盖章，胡须。",
    "乙方可否转租和应否付款，甲方须否同意，由法院认定。",
    "银行发生可疑交易，学校产生可燃气体和可回收物，供应商可信度，公司可供分配利润，公司可转换债券和企业可转债。",
    "会议晚一点开始，孩子们早一点睡觉。",
    "The time that the buyer has to cancel, the best rooms the hotel has to offer, and what guests have to say.",
    "How many days do customers have to return the 5 items?",
    "乙方须知，甲方不可抗力条款，乙方不可分割的权利，租户不可见的数据，若干文件。",
    "饮料例如果汁共5元，每个房间3人，每周天数为5天，周一到公司，周五-休息，放假到周五。",
    "Ms. Grey bought Part 10-12 and a 5G phone in the 90's.",
  ]) {
    assert.equal(writeOneWay(text), text.normalize("NFKC"));
  }
  for (const [text, written] of [
    ["The trains leave at 5 and 8 p.m.", "The trains leave at 5 and 20:00."],
    // Five dollars or five million: only what a range says of both ends is written out.
    ["The plants cost $5, $7 and $9 million, $5 or $7m, €5/€7k, 5 and 7k, and 80, 10 and 10k.", "The plants cost $5, $7 and $9 million, $5 or $7 m, €5/€7k, 5 and 7k, and 80, 10 and 10k."],
    ["The tree has 2k leaves, where k is the depth.", "The tree has 2k leaves, where k is the depth."],
    ["注册资本分别为500、300和200万元，由5000降至3000万元，为2或3万元。", "注册资本分别为500、300和200万元,由5000降至3000万元,为2或3万元。"],
    ["The level is 3.5 to 8 p.m.", "The level is 3.5 to 20:00."],
    ["Come on 5 March 2-5 p.m. or on March 6 – 8 p.m. for lunch.", "Come on March 5 14:00 to 17:00 or on March 6 – 20:00 for lunch."],
    ["At 17:30 the 8 amps fuse blew, at 9:00 it was new.", "At 17:30 the 8 amps fuse blew, at 9:00 a.m. it was new."],
  ]) {
    assert.equal(writeOneWay(text), written);
  }
});

test("a statement is read in the notation of the sentence it is about", () => {
  checkTable([
    ["The fee is 20%. The deposit is 20 per cent.", ["The fee is 20 percent.", "The deposit is 20 percent.", "The deposit is 20%."], ["The rent is 20 percent."]],
    // "has to" is no obligation to the check, so "must" written that way does not contradict the "can" of the other sentence.
    ["The owner has to leave. The tenant can leave by noon.", [], ["The tenant must leave by noon."]],
    ["The owner has to leave and the tenant can leave by noon.", [], ["The tenant must leave by noon."]],
    ["The owner can stay. The tenant has to leave by noon.", ["The tenant must leave by noon."], ["The owner must stay."]],
    // One statement in two parts: the figures of the second say what the first is about.
    ["The rate fell in the years 1999 and 2000 when it was highest (32.9% and 32.8%).", ["The rate fell in the years 1999 and 2000 when it was highest (32.9 percent and 32.8 percent)."], ["The rate fell in the years 1999 and 2000 when it was highest (32.9 percent and 32.7 percent)."]],
  ]);
});

test("who does what, how much and when stays, whatever the notation", () => {
  checkTable([
    ["The buyer pays the seller 5% interest.", ["The buyer pays the seller five percent interest."], ["The seller pays the buyer five percent interest.", "The buyer pays the seller six percent interest."]],
    ["The fee is A$500.", [], ["The fee is US$500."]],
    ["The rent is 900 euros plus VAT.", ["The rent is €900 plus VAT."], ["The rent is €90 plus VAT."]],
    ["The fee is $1,000,000.", [], ["The fee is about a million dollars."]],
    ["The night shift runs from 02:00 to 05:00 PM.", [], ["The night shift runs from 2 a.m. to 5 p.m."]],
    ["The office opens at 21:15.", ["The office opens at 9:15 p.m."], ["The office opens at 9:15.", "The office opens at 9:15 a.m."]],
    ["The run takes 5 min 30 sec.", ["The run takes 5 minutes 30 seconds."], ["The run takes at least 30 seconds."]],
    ["No tenant has to pay 5 euros.", [], ["The tenant must pay 5 euros."]],
    ["The tenant doesn't have to pay 5 euros.", ["The tenant is not required to pay 5 euros."], ["The tenant must not pay 5 euros.", "The tenant is not allowed to pay 5 euros."]],
    ["The seller can not only refuse the 5 items but also return them.", [], ["The seller cannot refuse the 5 items."]],
    ["第3层以上的住户付5元。", [], ["至少3层的住户付5元。"]],
    ["No. 1 may be terminated without notice.", [], ["No one may be terminated without notice."]],
    ["The fee is HK$5 million.", [], ["The fee is $5,000,000."]],
    ["The fee is S$5m.", [], ["The fee is $5,000,000."]],
    ["The fee is US$5 million.", ["The fee is US$5m.", "The fee is US$5,000,000."], ["The fee is US$5 billion."]],
    ["The deposit of 500 euros possibly changes.", ["The deposit of €500 possibly changes."], ["The deposit of €50 possibly changes."]],
    ["合同于二〇二四年三月五日前终止。", [], ["合同于2024-03-05终止。"]],
    ["合同于2024-03-05前终止。", [], ["合同于2024-03-05终止。", "合同于2024年3月5日终止。"]],
    ["该地区有20至30万名居民。", [], ["该地区有20至300000名居民。"]],
    // The yuan is a currency like others where the text names one.
    ["合同总价为人民币5000元。", ["合同总价为5000元。", "合同总价为RMB 5000。", "合同总价为¥5000。"], ["合同总价为港币5000元。", "合同总价为5000美元。"]],
    ["合同总价为港币5000元。", [], ["合同总价为人民币5000元。", "合同总价为RMB 5000。"]],
    ["套餐费用为¥5000。\n以上价格均为日元。", ["套餐费用为¥5000。"], ["套餐费用为5000元。", "套餐费用为人民币5000元。"]],
    ["办公室位于二层。", [], ["办公室有两层。", "办公室位于两层。"]],
    ["试用期为一年半。", [], ["试用期为12个月。"]],
    ["工期为3周年。", [], ["工期为21天。"]],
    ["酒吧营业至晚上1点。", [], ["酒吧营业至下午1点。"]],
    ["乙方不是必须支付50元押金。", [], ["乙方不应支付50元押金。"]],
    ["押金毋须支付。", [], ["押金必须支付。"]],
    ["购票须知：儿童可以免费入园。", [], ["儿童必须购票。"]],
    ["申请人须携带2份原件，复印件不予受理。", [], ["申请人不应携带2份原件。"]],
    ["发票应当在三十日内开具。", ["发票应当在30天内开具。"], ["发票可以在30天内开具。"]],
    ["为应对疫情，医院增加了50张床位。", [], ["医院必须增加50张床位。"]],
    ["企业应对风险时可以降低成本。", [], ["企业必须降低成本。"]],
    ["公司应对员工进行2次培训。", ["公司应当对员工进行两次培训。"], ["公司可以对员工进行2次培训。"]],
    ["纳税人发生应税行为可以开具发票。", [], ["纳税人必须开具发票。"]],
    ["发生可疑交易时，银行应当在5个工作日内上报。", [], ["银行可以在5个工作日内上报。"]],
    ["The magazine costs A$5.", [], ["The magazine costs 5 dollars."]],
    ["The fee is -5 euros.", [], ["The fee is €5."]],
    ["By 3 March 200 000 people had voted.", [], ["By March 3.2 million people had voted.", "By March 3,200,000 people had voted."]],
    // The scale of the last figure can be that of the others.
    ["The fund invests EUR 5 to EUR 7 million.", ["The fund invests €5 million to €7 million."], ["The fund invests €5 to €7,000,000."]],
    ["The corpus has between 10 and 20k texts.", [], ["The corpus has between 10 and 20,000 texts."]],
    ["The salary is 40–50k euros.", [], ["The salary is 40 to 50,000 euros."]],
    ["Net profit fell from $12 to $9 million.", [], ["Net profit fell from $12 to $9,000,000."]],
    ["The plants cost €5, €7 and €9 million.", [], ["The plants cost €5, €7 and €9,000,000."]],
    ["The fine is $5 or $7m.", [], ["The fine is $5 or $7,000,000."]],
    ["The company cut the price of Model 3 to $30k.", ["The company cut the price of Model 3 to $30,000."], ["The company cut the price of Model 3 to $3,000."]],
    ["Plots of two and three hundred square metres are sold.", [], ["Plots of 2 and 300 square metres are sold."]],
    ["The event drew between a hundred and a thousand people.", [], ["The event drew 101,000 people."]],
    ["净利润由5,000降至3,000万元。", [], ["净利润由5,000降至30,000,000元。"]],
    ["香港员工的最低工资为每小时40元。", [], ["香港员工的最低工资为每小时人民币40元。"]],
    ["租金应当在每月1日至5日内支付。", [], ["租金应当在每月1至5天内支付。"]],
    ["仓库5:00关门。当库存低于20时，系统自动补货。", [], ["仓库上午5:00关门。"]],
    ["会议晚一点开始。", [], ["会议晚上1点开始。"]],
    ["The contract runs for 2 or 3 years.", [], ["The contract runs for 2 or 36 months."]],
    ["项目二期投资5000元。", [], ["项目两期投资5000元。"]],
    // "17:30" says that "9:00" is in the morning, "晚" that it is not.
    ["会议在17:30结束。晚宴9:00开始。", [], ["晚宴上午9:00开始。"]],
    ["The dropout is .5.", ["The dropout is 0.5."], ["The dropout is 5."]],
    ["会议在17:30结束。早餐9:00开始。", ["早餐上午9:00开始。"], ["早餐晚上9:00开始。"]],
    ["午餐在下午12:30开始。", ["午餐在下午12点半开始。"], ["午餐在上午12:30开始。", "午餐在0:30开始。"]],
    ["折扣率为5%至10%。", ["折扣率为5%～10%。"], ["折扣率为5%～15%。"]],
    ["If the rent is not paid, the tenant has to pay 5 euros.", ["If the rent is not paid, the tenant must pay 5 euros."], ["If the rent is not paid, the tenant need not pay 5 euros."]],
    ["No vehicle lighter than 3.5 tonnes has to pay 5 euros.", [], ["No vehicle lighter than 3.5 tonnes must pay 5 euros."]],
    ["No visitor of the U.S. Embassy has to pay 5 euros.", [], ["No visitor of the U.S. Embassy must pay 5 euros."]],
    ["No visitor in bldg. 5 has to register.", [], ["No visitor in bldg. 5 shall register."]],
    ["No employee of Miller GmbH & Co. KG is obliged to pay 5 euros.", [], ["No employee of Miller GmbH & Co. KG shall pay 5 euros."]],
    [`No visitor of the exhibition ${"with paintings of the region ".repeat(9)}has to pay 5 euros.`, [], ["No visitor of the exhibition must pay 5 euros."]],
    ["Nowhere in the building do visitors have to pay 5 euros.", [], ["Nowhere in the building shall visitors pay 5 euros."]],
    ["4.2 If the rent is not paid, the tenant has to pay 5 euros.", ["If the rent is not paid, the tenant must pay 5 euros."], ["If the rent is paid, the tenant must pay 5 euros."]],
    ["- If the rent is not paid, the tenant has to pay 5 euros.", ["If the rent is not paid, the tenant must pay 5 euros."], []],
    ["The time that consumers have to cancel the contract is 14 days.", [], ["Consumers must cancel the contract."]],
    ["The brochure lists the 5 museums the city has to offer.", [], ["The city must offer 5 museums."]],
    ["Hardly any tenant has to pay 5 euros.", [], ["Hardly any tenant must pay 5 euros."]],
    ["If the alarm rings, no nurse, doctor or visitor has to pay 5 euros.", [], ["If the alarm rings, no nurse, doctor or visitor must pay 5 euros."]],
    ["In the event that the rent is not paid within 2.5 days, the tenant has to pay 5 euros.", ["In the event that the rent is not paid within 2.5 days, the tenant must pay 5 euros."], []],
    ["According to clause no. 5, the tenant has to pay 5 euros.", ["According to clause no. 5, the tenant must pay 5 euros."], []],
    ["As of December 31, 2,020 patients took part.", [], ["As of 2020-12-31 patients took part."]],
    ["东京店的门票为¥3000。", ["东京店的门票为¥3,000。"], ["东京店的门票为人民币3000元。"]],
    ["If the rent is paid, no tenant has to pay 5 euros.", [], ["If the rent is paid, the tenant must pay 5 euros.", "If the rent is paid, no tenant must pay 5 euros."]],
  ]);
});

test("a duty or a permission that a sentence does not state is not read as one", () => {
  const duty = ["The tenant must pay 5 euros.", "The tenant is required to pay 5 euros."];

  checkTable([
    ["Does the tenant have to pay 5 euros? No.", [], duty],
    ["Q: Does the tenant have to pay 5 euros?\nA: Yes, on arrival.", duty, []],
    ["The tenant has to pay 5 euros. Is it refunded? No.", duty, []],
    ["If the tenant has to pay 5 euros, he gets a receipt.", ["If the tenant must pay 5 euros, he gets a receipt."], duty],
    ["It depends on the contract whether\nthe tenant has to pay 5 euros.", ["It depends on the contract whether the tenant must pay 5 euros."], duty],
    ["If the tenant is late, he has to pay 5 euros.", ["If the tenant is late, he must pay 5 euros."], []],
    ["It is a myth that the tenant has to pay 5 euros.", [], duty],
    ["The tenant may also have to pay 5 euros.", [], duty],
    ["The parties dispute whether the tenant is allowed to keep 5 pets.", [], ["The tenant may keep 5 pets."]],
    ["If the tenant is not allowed to keep 5 pets, he can cancel.", [], ["The tenant must not keep 5 pets."]],
    ["No visitor of the exhibition\nhas to pay 5 euros.", [], ["No visitor of the exhibition must pay 5 euros."]],
    ["乙方应支付押金5000元吗？否。", [], ["乙方应当支付押金5000元。"]],
    ["乙方是否应支付押金5000元，由双方另行约定。", ["乙方是否应当支付押金5000元，由双方另行约定。"], ["乙方应当支付押金5000元。"]],
    ["如果乙方应支付押金5000元，甲方出具收据。", ["如果乙方应当支付押金5000元，甲方出具收据。"], ["乙方应当支付押金5000元。"]],
    ["乙方应支付押金5000元的，甲方出具收据。", [], ["乙方应当支付押金5000元。"]],
    ["乙方应否支付押金5000元，由法院认定。", [], ["乙方应当支付押金5000元。"]],
    ["乙方可否转租房屋给3人，由双方另行约定。", [], ["乙方可以转租房屋给3人。"]],
    ["员工应如实说明请假3天的情况。", ["员工应当如实说明请假3天的情况。"], []],
    ["每月工资发放时间最迟不得超过15日。", [], ["每月工资发放时间最迟不得超过15天。"]],
    ["乙方最迟应提前30日通知甲方。", ["乙方最迟应提前30天通知甲方。"], ["乙方最迟应提前3天通知甲方。"]],
  ]);
});

test("a figure the check does not see in the notation of the source is still checked", () => {
  checkTable([
    ["押金为伍拾万元整，租金为叁万元整。", ["押金为500,000元，租金为30,000元。"], ["押金为30,000元。", "租金为500,000元。"]],
    ["违约金为百分之五，滞纳金为百分之十。", ["违约金为5%，滞纳金为10%。"], ["违约金为10%。", "滞纳金为5%。"]],
    ["乙方应返还五把椅子和三把钥匙。", ["乙方应返还5把椅子和3把钥匙。"], ["乙方应返还5把钥匙。", "乙方应返还3把椅子。"]],
    ["第2步核对合同的金额，哪一条都不能跳过。", [], ["第1步核对合同的金额，哪一条都不能跳过。"]],
    // "8:00" would be two figures.
    ["Opening time: 8 a.m.\nClosing time: 5 p.m.", ["The opening time is 8 AM.", "The closing time is 5 PM."], ["The opening time is 5 PM.", "The opening time is 8 PM.", "The opening time is 9 AM."]],
  ]);
});

test("a period that ends a sentence stays in every notation", () => {
  checkTable([
    ["The office closes at 5 PM. Rooms are cleaned daily.", ["The office closes at 17:00.", "Rooms are cleaned daily."], ["The office closes at 17:00 daily.", "The office is cleaned daily at 5 p.m."]],
    ["The office closes at 5 p.m. Rooms are cleaned daily.", ["The office closes at 17:00."], ["The office closes at 17:00 daily."]],
    ["The contract starts on 5 Jan. Disputes are settled in Rome.", ["The contract starts on January 5."], ["The contract starts on January 5 in Rome."]],
    ["The office opens at 8 a.m. Monday to Friday.", ["The office opens at 8 AM Monday to Friday."], ["The office opens at 8 AM Monday to Saturday."]],
  ]);
});

test("an opening that says nothing is left out of the check, one that says something is not", () => {
  checkTable([
    ["The buyer pays the seller 5% interest.",
      ["Specifically, the buyer pays the seller 5% interest.", "In addition, the buyer pays the seller 5% interest.", "According to the document, the buyer pays the seller 5% interest.", "Based on the provided evidence, the buyer pays the seller five percent interest."],
      ["Specifically, the seller pays the buyer 5% interest.", "According to the contract, the buyer pays the seller 5% interest.", "According to Smith, the buyer pays the seller 5% interest."]],
    ["押金为3600元。", ["具体来说，押金为3600元。", "根据提供的文档，押金为3600元。"], ["具体来说，押金为3000元。", "根据合同，押金为3600元。"]],
  ]);
});

test("what an answer says of the authors, the paper says with \"we\"", () => {
  checkTable([
    ["We use a dropout of 0.5 for our encoder.",
      ["The authors use a dropout of 0.5 for their encoder."],
      ["The authors do not use a dropout of 0.5 for their encoder.", "The researchers use a dropout of 0.5 for their encoder.", "The tenants use a dropout of 0.5 for their encoder."]],
    ["We use a dropout of 0.5, and our model is trained for 5 days.", ["The authors use a dropout of 0.5, and their model is trained for 5 days."], ["The authors use a dropout of 0.5, and their model is trained for 6 days."]],
    ["We do not use dropout for the encoder.", ["The authors do not use dropout for the encoder."], ["The authors use dropout for the encoder."]],
    ["Unlike BERT, we use 5 layers.", ["Unlike BERT, the authors use five layers."], ["The authors of BERT use five layers.", "The authors from Google use five layers.", "In BERT, the authors use five layers."]],
    ["In this paper, we use 5 layers.", ["In this paper, the authors use five layers.", "The authors of this paper use five layers."], ["In the paper of Smith, the authors use five layers."]],
    ["In Section 3, we use 5 layers.", ["In Section 3, the authors use five layers."], []],
    ["One participant said: \"We like the 5 designs.\"", [], ["The authors like the 5 designs."]],
    ["One participant was happy: “It is easy.\nWe like the 5 designs.” We thank all participants.", [], ["The authors like the 5 designs."]],
    // The quote begins on the page before.
    ["It is easy. We like the 5 designs.” (P12)", [], ["The authors like the 5 designs."]],
    ["P7: We like the 5 designs. We thank all participants.", [], ["The authors like the 5 designs."]],
    ["One participant said: 'It is easy. We like the 5 designs.' We thank all participants.", [], ["The authors like the 5 designs."]],
    ["P7: It was a hard year. We like the 5 designs.", [], ["The authors like the 5 designs."]],
    ["Nurse (Berlin): It was a hard year. We like the 5 designs.", [], ["The authors like the 5 designs."]],
    ["We like the 5 designs. (Nurse 2)", [], ["The authors like the 5 designs."]],
    ["Abstract: Models are slow. We use 5 layers.", ["The authors use 5 layers."], []],
    ["Abstract: We use 5 layers.", ["The authors use 5 layers."], []],
    ["Q1: Are models slow?\nWe use 5 layers.", ["The authors use 5 layers."], []],
    ["Experiment 1: Layers\nWe use 5 layers.", ["The authors use 5 layers."], []],
    ["We use 5 layers on 8 P100 GPUs. Speaker 1 asks. We interviewed 12 nurses (P1–P12). We use a decoder (see Table 2).", ["The authors use 5 layers on 8 P100 GPUs."], []],
    ["Table 1: Examples of tweets\nnegative We hate the 5 phones.", [], ["The authors hate the 5 phones."]],
    // Who has said it can stand behind the words, or before them at the start of a line, which the excerpt does not show.
    ["It is easy. We like the 5 designs. (patient 7)", [], ["The authors like the 5 designs."]],
    ["It is easy. We like the 5 designs. [Nurse A]", [], ["The authors like the 5 designs."]],
    ["It is easy. We like the 5 designs (P7).", [], ["The authors like the 5 designs."]],
    ["It is easy. We like the 5 designs. — Anna, 34", [], ["The authors like the 5 designs."]],
    ["4 Results\nNurse: It is easy. We like the 5 designs.", [], ["The authors like the 5 designs."]],
    ["4 Results\n- Midwife 4: It is easy. We like the 5 designs.", [], ["The authors like the 5 designs."]],
    ["4 Results\nMaria: It is easy. We like the 5 designs.", [], ["The authors like the 5 designs."]],
    ["Q. Is it easy? A. It was a hard year. We like the 5 designs.", [], ["The authors like the 5 designs."]],
    ["Several nurses described the change: It is easy. We like the 5 designs.", [], ["The authors like the 5 designs."]],
  ]);
});

test("a source that does not say it still refuses the statement", () => {
  const statement = "The fee is five euros [Source 1][Source 2].";

  assert.equal(isDelivered(statement, "The fee is 5 euros.", "The fee is €5."), true);
  assert.equal(isDelivered(statement, "The fee is 5 euros.", "The deposit is 9 euros."), false);
  assert.equal(isDelivered("The fee is five euros [Source 2].", "The fee is 5 euros.", "The deposit is 9 euros."), false);
  assert.equal(isDelivered("According to report-2, the fee is five euros [Source 1].", "The fee is 5 euros.", "The deposit is 9 euros."), false);
});

test("the same value in two notations is no difference between two documents", () => {
  const isAccepted = (...statements) =>
    evaluateClaimSupport({
      answerText: ["Differences:", ...statements.map(([name, statement], index) => `- handbook-${name} ${statement} [Source ${index + 1}]`)].join("\n"),
      citations: statements.map(([name, , source], index) => ({ rank: index + 1, docId: name, fileName: `handbook-${name}.pdf`, evidenceText: source })),
    }).claims.every((claim) => claim.supported);

  for (const [one, other, expected] of [
    ["sets a fee of $5 million.", "sets a fee of $5,000,000.", false],
    ["sets a fee of $5 million.", "sets a fee of $6,000,000.", true],
    ["allows breaks of 5 hrs.", "allows breaks of 5 hours.", false],
    ["allows breaks of 5 hrs.", "allows breaks of 5 min.", true],
    ["says that tenants are allowed to keep pets.", "says that tenants are not allowed to keep pets.", true],
    ["states that check-in starts at 3 p.m.", "states that check-in starts at 11 a.m.", true],
    ["states that check-in starts at 3 p.m.", "states that check-in starts at 15:00.", false],
    ["states that the office is closed on March 1st.", "states that the office is closed on May 1st.", true],
  ]) {
    assert.equal(isAccepted(["alpha", one, `The handbook ${one}`], ["beta", other, `The handbook ${other}`]), expected, `${one} / ${other}`);
  }
});

test("a name behind \"the Customer\" is no letter that names the customer", () => {
  checkTable([
    ["The contract was signed by the Customer B. Smith in 2019.", ["The Customer B. Smith signed the contract in 2019."], ["The Customer B. Miller signed the contract in 2019."]],
    ["The fee is paid by the Customer A. Invoices are sent monthly.", ["The fee is paid by the Customer A.", "Invoices are sent monthly."], ["The fee is paid by the Customer A monthly."]],
  ]);
});

test("the judge is asked about a number in another notation, not about another number", () => {
  for (const [claim, evidence, expected] of [
    ["The office closes at 5 p.m.", "Opening hours: 9:00–17:00", true],
    ["There are 17 rooms.", "Opening hours: 9 a.m. to 5 p.m.", false],
    ["The cost is 5,000,000 euros.", "费用为500万欧元。", true],
    ["The cost is 50,000 euros.", "费用为500万欧元。", false],
    ["Three people signed.", "Signed on 5 March 2024", false],
    ["合同期为三个月，费用为50万元。", "费用为500,000元。", false],
  ]) {
    assert.equal(claimNumbersAppearInEvidence(claim, evidence), expected, `${claim} <- ${evidence}`);
  }
});

test("a long text of one repeated piece is read in time", () => {
  for (const piece of ["3万亿", "甲方应付款，", "公司对于投诉在", "5k ", "$5 or ", "5 March ", "1,000,", "5 p.m. ", "not has to ", "B.A., B.S., M.A., ", "“we", "said: ", "min. ", "A. ", "if he must ", "如必须"]) {
    const text = `${piece.repeat(Math.ceil(40_000 / piece.length))} shall pay.`;
    const startedAt = performance.now();

    writeOneWay(text);
    evaluateClaimSupport({ answerText: "The authors pay five euros [Source 1].", citations: [{ rank: 1, docId: "doc-1", fileName: "report.pdf", evidenceText: text.slice(-3000) }] });
    // The time of a quadratic pattern is a multiple of this, also on a slow computer.
    assert.ok(performance.now() - startedAt < 5_000, piece);
  }
});
