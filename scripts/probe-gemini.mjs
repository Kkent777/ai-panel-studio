// Run once from the backend environment of a confirmed free-tier project.
const key = process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim();
if (!key) {
  console.log("SKIP 未配置后端 Gemini API Key，未发请求。");
} else {
  const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash-lite").trim();
  const url = new URL(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
  );
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      redirect: "error",
      body: JSON.stringify({
        contents: [{ parts: [{ text: "你好" }] }],
        generationConfig: { maxOutputTokens: 64 },
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    const parts = result.candidates?.[0]?.content?.parts ?? [];
    const reply = parts.filter(part => !part.thought).map(part => part.text ?? "").join("").trim();
    if (!reply) throw new Error("响应没有可见文本");
    console.log(JSON.stringify({ model, modelVersion: result.modelVersion, reply }));
  } catch (error) {
    console.error(`FAIL ${model} — ${error.message}`);
    process.exitCode = 1;
  }
}
