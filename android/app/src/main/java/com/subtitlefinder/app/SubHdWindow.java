package com.subtitlefinder.app;

import android.app.Activity;
import android.app.Dialog;
import android.os.Handler;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import org.json.JSONObject;

// 原站验证仅在前台展示。切换微信保留 WebView，不把 Cookie 或验证码传给主页面。
final class SubHdWindow {
    private static SubHdWindow active;
    private final String id, target, sid, script;
    private final WebView web;
    private final Dialog dialog;
    private final AvLogin.PageReceiver receiver;
    private final Handler handler = new Handler(android.os.Looper.getMainLooper());
    private String matched;
    private String loaded;
    private boolean reading;

    static void open(Activity activity, String id, String url, AvLogin.PageReceiver receiver) {
        if (active != null || activity.isFinishing() || activity.isDestroyed() ||
                !url.matches("https://subhd\\.tv/a/[a-zA-Z0-9_-]+") ||
                !((androidx.lifecycle.LifecycleOwner) activity).getLifecycle().getCurrentState()
                    .isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) {
            receiver.accept("{\"error\":\"请返回前台后重试 SubHD\"}", "");
            return;
        }
        try (java.io.InputStream input = activity.getAssets().open("public/subhd-page.js");
             java.util.Scanner scanner = new java.util.Scanner(input, "UTF-8").useDelimiter("\\A")) {
            new SubHdWindow(activity, id, url, scanner.next(), receiver);
        } catch (Exception e) {
            if (active != null) active.fail("SubHD 窗口打开失败");
            else receiver.accept("{\"error\":\"SubHD 窗口打开失败\"}", "");
        }
    }

    static void stop(String id) {
        if (active != null && active.id.equals(id)) active.fail("SubHD 验证已取消");
    }

    private boolean allowed(String url) {
        return target.equals(url) || (url != null && url.matches("https://subhd\\.tv/down/[a-zA-Z0-9_-]+"));
    }

    private SubHdWindow(Activity activity, String id, String url, String source, AvLogin.PageReceiver receiver) {
        this.id = id;
        this.receiver = receiver;
        target = url;
        sid = url.substring(url.lastIndexOf('/') + 1);
        script = source + "(" + JSONObject.quote(sid) + ",true)";
        dialog = new Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar);
        web = new WebView(activity);
        active = this;
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setSupportMultipleWindows(true);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                return request.isForMainFrame() && !allowed(request.getUrl().toString());
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                loaded = null;
                matched = null;
                if (!allowed(url)) fail("SubHD 页面已变化");
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (active == SubHdWindow.this && allowed(url) && url.equals(view.getUrl())) loaded = url;
            }
            @Override public void onReceivedError(WebView view, android.webkit.WebResourceRequest req,
                                                    android.webkit.WebResourceError error) {
                if (req.isForMainFrame()) fail("SubHD 页面加载失败");
            }
        });
        LinearLayout box = new LinearLayout(activity);
        box.setOrientation(LinearLayout.VERTICAL);
        Button close = new Button(activity);
        close.setText("取消 SubHD 验证");
        close.setOnClickListener(v -> stop(id));
        box.addView(close);
        box.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        dialog.setContentView(box);
        dialog.setOnDismissListener(d -> stop(id));
        dialog.show();
        web.loadUrl(url);
        handler.postDelayed(this::poll, 450);
        handler.postDelayed(() -> fail("SubHD 验证超时"), 295000);
    }

    private void poll() {
        if (active != this || reading) return;
        String url = web.getUrl();
        if (!allowed(url) || !url.equals(loaded) || !dialog.isShowing() || !web.isShown()) {
            handler.postDelayed(this::poll, 450);
            return;
        }
        web.evaluateJavascript(script, value -> {
            if (active != this) return;
            if (!url.equals(loaded)) { handler.postDelayed(this::poll, 450); return; }
            if ("\"blocked\"".equals(value)) { fail("SubHD 字幕编号不匹配"); return; }
            if ("\"limited\"".equals(value)) { fail("SubHD 今日下载已达上限"); return; }
            if ("\"matched\"".equals(value) && url.equals(web.getUrl())) matched = url;
            if (value != null && value.startsWith("{")) {
                try {
                    JSONObject file = new JSONObject(value);
                    receive(file.getString("link"), file.getString("name"));
                } catch (Exception e) { fail("SubHD 未返回匹配的字幕文件"); }
                return;
            }
            handler.postDelayed(this::poll, 450);
        });
    }

    private void receive(String link, String name) {
        if (matched == null || !matched.equals(web.getUrl()) || !link.startsWith("blob:https://subhd.tv/")) {
            fail("SubHD 未返回匹配的字幕文件");
            return;
        }
        reading = true;
        web.evaluateJavascript("window.__sfFile=null;fetch(" + JSONObject.quote(link) +
            ").then(r=>r.blob()).then(b=>{if(!b.size||b.size>4194304)throw Error();" +
            "const r=new FileReader();r.onload=()=>window.__sfFile={base64:r.result.split(',')[1]};" +
            "r.onerror=()=>window.__sfFile={error:true};r.readAsDataURL(b)})" +
            ".catch(()=>window.__sfFile={error:true});void 0", value -> readFile(name));
    }

    private void readFile(String name) {
        if (active != this) return;
        web.evaluateJavascript("window.__sfFile || null", value -> {
            if (active != this) return;
            if ("null".equals(value)) { handler.postDelayed(() -> readFile(name), 250); return; }
            try {
                JSONObject page = new JSONObject(value);
                if (!page.has("base64")) throw new java.io.IOException();
                finish(page.put("fileName", name).put("sid", sid).toString());
            } catch (Exception e) { fail("SubHD 文件为空、过大或读取中断"); }
        });
    }

    private void fail(String error) { finish("{\"error\":" + JSONObject.quote(error) + "}"); }

    private void finish(String result) {
        if (active != this) return;
        active = null;
        handler.removeCallbacksAndMessages(null);
        dialog.dismiss();
        web.stopLoading();
        web.destroy();
        receiver.accept(result, "");
    }
}
