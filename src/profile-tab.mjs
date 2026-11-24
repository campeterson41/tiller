// Pass the receipt from "tiller profile" inside the supported Chrome extension runtime.
export async function claimProfileTab(browser, receipt) {
  const matches = (await browser.user.openTabs()).filter(tab =>
    tab.url === receipt.marker && tab.title === receipt.title);
  if (matches.length !== 1) throw Error("Tiller task tab is missing or ambiguous");
  const tab = await browser.user.claimTab(matches[0]);
  await tab.playwright.getByRole("heading",{name:"Tiller workspace ready",exact:true})
    .waitFor({state:"visible",timeoutMs:5000});
  return tab;
}
