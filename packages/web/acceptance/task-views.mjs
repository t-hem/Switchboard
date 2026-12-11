// Called from the isolated task-launch rehearsal with two disposable daemons.
export async function verifyTaskViews({ intake, worker, token, taskId, setHost }) {
  const { default: puppeteer } = await import(process.env.PUPPETEER_MODULE ?? "puppeteer");
  const { preview } = await import("vite");
  const site = await preview({
    root: "packages/web",
    preview: { host: "127.0.0.1", port: 0 },
    logLevel: "silent",
  });
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: true,
      executablePath: process.env.CHROME_BIN,
      args: ["--no-sandbox"],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, isMobile: true });
    await page.evaluateOnNewDocument(
      (hosts) => {
        localStorage.setItem("switchboard.hosts", JSON.stringify(hosts));
        localStorage.setItem("switchboard.clientId", "t4-fixture");
      },
      [
        ["Intake", intake],
        ["Worker", worker],
      ].map(([label, baseUrl]) => ({ id: label, label, baseUrl, token })),
    );
    await page.goto("http://127.0.0.1:" + site.httpServer.address().port);
    const click = async (text, exact = true) => {
      const element = await page.waitForFunction(
        (t, exact) =>
          [...document.querySelectorAll("button")].find(
            (b) => b.offsetWidth && (exact ? b.innerText === t : b.innerText.includes(t)),
          ),
        {},
        text,
        exact,
      );
      await element.asElement().click();
    };
    await click("Applications");
    await page.waitForFunction(() => document.body.innerText.includes("Worker · Permanent agent"));
    const rename = await page.waitForSelector('button[title="Edit session title"]', {visible:true});
    const originalLabel = await rename.evaluate(el => el.getAttribute("aria-label"));
    page.once("dialog", dialog => dialog.accept("Operator title"));
    await rename.click();
    const renamed = await page.waitForSelector('button[aria-label="Edit title for Operator title"]');
    page.once("dialog", dialog => dialog.accept(""));
    await renamed.click();
    await page.waitForFunction(label => [...document.querySelectorAll('button[title="Edit session title"]')]
      .some(el => el.getAttribute("aria-label") === label), {}, originalLabel);
    await click("Tasks");
    await page.waitForFunction(
      () =>
        document.body.innerText.includes("All sources") &&
        [...document.querySelectorAll("option")].some((o) => o.value === "fixture"),
    );
    async function selectOption(value) {
      const select = await page.waitForFunction(v => [...document.querySelectorAll("select")]
        .find(s => [...s.options].some(o => o.value === v)), {}, value);
      await select.asElement().select(value);
    }
    await selectOption("fixture");
    await selectOption("target");
    await setHost();
    await click("fixture · running", false);
    await page.waitForFunction((id) => document.body.innerText.includes(id), {}, taskId);
    await click("Open session");
    await page.waitForSelector(".xterm-screen", { visible: true });
    await page.close();
  } finally {
    await browser?.close();
    await new Promise((resolve) => site.httpServer.close(resolve));
  }
}
