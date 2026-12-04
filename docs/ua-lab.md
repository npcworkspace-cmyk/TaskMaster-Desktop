# 验证线上页面的 UA

在 TaskMaster Desktop 主页打开「UA 调试」，填入你控制的 HTTPS 页面。首次测试一个站点时，将软件给出的一行校验码放到该站点的 `/.well-known/taskmaster-ua.txt`，再点「验证并预览」。校验文件须在同一 HTTPS 来源直接返回。一次验证可以用于本次打开软件后的多次同源对比。

选择当前默认 UA、内置 Chromium、示例或自定义 UA，打开独立预览。「Chromium（内置版本）」沿用本机平台和内置版本的 `Chrome/<版本>` 字段。软件会分别显示选定值、浏览器发送的请求头、网站回显的接收值和页面脚本读到的 UA。预览使用 TaskMaster Desktop 自带的 Chromium。

## 让页面返回服务器收到的 UA

调试窗口给被测试的页面请求加上一次性的 `X-TaskMaster-UA-Test`。在**该页面的响应**里原样返回这条标记，并把站点收到的 `User-Agent` 写到 `X-TaskMaster-UA-Received`。普通访问可以照常处理。测试响应请设为不可缓存，让 CDN 或反向代理把两条响应头传回浏览器。

下面是 Node.js HTTP 或 Express 可在现有页面处理逻辑中调用的示例。请在写出页面响应前调用。

```js
function exposeReceivedUserAgent(req, res) {
  const testId = req.headers['x-taskmaster-ua-test'];
  const received = req.headers['user-agent'];
  if (typeof testId !== 'string' || !/^[a-f0-9]{48}$/.test(testId)) return;
  if (typeof received !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(received)) return;
  res.setHeader('X-TaskMaster-UA-Test', testId);
  res.setHeader('X-TaskMaster-UA-Received', received);
  res.setHeader('Cache-Control', 'private, no-store');
}
```

软件只把对应本次主文档请求的回显用作接收证据。网站没提供回显、标记不一致，或缓存直接返回页面时，会显示「无法确认」。如果网站回显的值与选定 UA 不同，会显示两者供比对。选择的 UA 作用于已验证的来源，第三方资源请求使用浏览器默认 UA。
