import { test } from "node:test";
import assert from "node:assert/strict";
import { addressValue, brandOf, cardExpired, cardValue, fieldKey, formKind, groupCard, maskCard, pickOption, readExpiry, validCard } from "../src/forms.ts";
import type { AddressItem, CardItem } from "../src/vault.ts";

const card: CardItem = { type: "card", name: "Everyday", holder: "June Harbour Reed", number: "4242 4242 4242 4242", month: 8, year: 2029, cvc: "123" };
const home: AddressItem = { type: "address", name: "Home", first: "June", last: "Reed", line1: "12 Corniche Rd", line2: "Apt 4", city: "Alexandria", state: "Alexandria", zip: "21500", country: "EG", phone: "+20 100 123 4567", email: "june@example.com" };

test("card numbers: check digit, brand, mask", () => {
  assert.ok(validCard("4242 4242 4242 4242") && validCard("378282246310005") && validCard("5555555555554444"));
  for (const bad of ["4242 4242 4242 4241", "1234", "0000000000000000", ""]) assert.ok(!validCard(bad), bad);
  assert.deepEqual(["4242", "5555", "2223", "3782", "6011", "5078"].map(brandOf), ["Visa", "Mastercard", "Mastercard", "Amex", "Discover", "Meeza"]);
  assert.equal(maskCard(card), "Visa •••• 4242");
  assert.equal(groupCard("378282246310005"), "3782 822463 10005");
  assert.deepEqual([readExpiry("08/29"), readExpiry("8 / 2029"), readExpiry("0829"), readExpiry("13/29")], [{ month: 8, year: 2029 }, { month: 8, year: 2029 }, { month: 8, year: 2029 }, null]);
  assert.ok(cardExpired({ month: 11, year: 2026 }, new Date("2026-12-25")) && !cardExpired({ month: 12, year: 2026 }, new Date("2026-12-25")));
});

test("fields: the page's own word first", () => {
  assert.equal(fieldKey("section-a billing cc-number", ["x"]), "ccNumber");
  assert.equal(fieldKey("shipping address-level1", ["city"]), "state");
  assert.equal(fieldKey("username webauthn", ["Email address"]), null);
  assert.equal(fieldKey("one-time-code", ["Security code"]), null);
});

test("fields: from their names and labels, as real checkouts write them", () => {
  const cases: [string[], string | null][] = [
    [["cardNumber", "Card number"], "ccNumber"], [["cc-number"], "ccNumber"], [["checkout[credit_card][name]", "Name on card"], "ccName"], [["cardholder"], "ccName"],
    [["MM / YY"], "ccExp"], [["expiryDate", "Expiration date (MM/YY)"], "ccExp"], [["cc_exp_month"], "ccMonth"], [["expYear"], "ccYear"], [["cvv2"], "ccCvc"], [["securityCode", "Card security code"], "ccCvc"],
    [["billingAddress.line1", "Address"], "line1"], [["address_2", "Apartment, suite, etc. (optional)"], "line2"], [["postalCode"], "zip"], [["ZIP code"], "zip"], [["city", "Town / City"], "city"],
    [["shipping_state", "State / Province"], "state"], [["governorate"], "state"], [["firstName"], "first"], [["billing_last_name"], "last"], [["Full name"], "name"], [["phone_number", "Mobile"], "phone"], [["emailAddress", "Email address"], "email"],
    [["العنوان"], "line1"], [["المدينة"], "city"], [["رقم البطاقة"], "ccNumber"], [["Straße", "strasse"], "line1"], [["Prénom"], "first"],
    [["countryCode", "Country code"], null], [["giftCardNumber", "Gift card number"], null], [["q", "Search by city"], null], [["promo_code"], null], [["username"], null], [["companyName", "Company (optional)"], "company"], [["comment"], null],
  ];
  for (const [own, want] of cases) assert.equal(fieldKey("", own), want, own.join(" | "));
});

test("one email or name box is not an address form", () => {
  assert.deepEqual(formKind(["email", null]), { card: false, address: false });
  assert.deepEqual(formKind(["first", "last", "email"]), { card: false, address: false });          // a sign-up
  assert.deepEqual(formKind(["name", "line1", "city", "zip"]), { card: false, address: true });
  assert.deepEqual(formKind(["ccNumber", "ccExp", "ccCvc"]), { card: true, address: false });
});

test("the way each field wants it", () => {
  assert.equal(cardValue(card, "ccNumber"), "4242424242424242");
  assert.deepEqual([{}, { maxLength: 4 }, { maxLength: 5 }, { placeholder: "MM/YYYY" }, { placeholder: "MM / YY", maxLength: 7 }, { type: "month" }].map((s) => cardValue(card, "ccExp", s)), ["08/29", "0829", "08/29", "08/2029", "08 / 29", "2029-08"]);
  assert.deepEqual([cardValue(card, "ccYear"), cardValue(card, "ccYear", { maxLength: 2 }), cardValue(card, "ccYear", { placeholder: "YY" })], ["2029", "29", "29"]);
  assert.deepEqual([cardValue(card, "ccFirst"), cardValue(card, "ccLast")], ["June", "Harbour Reed"]);
  assert.deepEqual([addressValue(home, "name"), addressValue(home, "country"), addressValue(home, "phone"), addressValue(home, "phone", { maxLength: 11 })], ["June Reed", "Egypt", "+20 100 123 4567", "01001234567"]);
});

test("dropdowns", () => {
  const o = (...x: [string, string][]) => x.map(([value, text]) => ({ value, text }));
  assert.equal(pickOption(o(["", "Month"], ["7", "07"], ["8", "08"]), "ccMonth", card, null), 2);
  assert.equal(pickOption(o(["", "Month"], ["a", "07 - July"], ["b", "08 - August"]), "ccMonth", card, null), 2);
  assert.equal(pickOption(o(["", "Year"], ["28", "2028"], ["29", "2029"]), "ccYear", card, null), 2);
  assert.equal(pickOption(o(["US", "United States"], ["EG", "Egypt"]), "country", null, home), 1);
  assert.equal(pickOption(o(["1", "Vereinigte Staaten"], ["2", "Ägypten"]), "country", null, home), 1);
  assert.equal(pickOption(o(["10", "Cairo Governorate"], ["11", "Alexandria Governorate"]), "state", null, home), 1);
  assert.equal(pickOption(o(["US", "United States"]), "country", null, home), -1);
});
