package com.subtitlefinder.app;

import android.content.Context;
import android.content.ContentResolver;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.util.Base64;
import java.io.InputStream;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;
import net.hampoelz.capacitor.nodejs.NodeJS;
import org.json.JSONArray;
import org.json.JSONObject;

final class SubtitleLibrary {
    private static final String[] COLUMNS = { Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME,
        Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED };
    private static final Pattern TEXT = Pattern.compile("(?i)\\.(srt|ass|ssa|vtt|sub|smi|sami|ttml|dfxp)$");
    private static final int MAX = 16 * 1024 * 1024;
    private final Map<String, Uri> files = new HashMap<>();

    private static String key(String value) {
        return UUID.nameUUIDFromBytes(value.getBytes(StandardCharsets.UTF_8)).toString();
    }

    private SharedPreferences roots(Context context) {
        return context.getSharedPreferences("subtitle-library", Context.MODE_PRIVATE);
    }

    synchronized void add(Context context, Uri tree) {
        roots(context).edit().putString(key(tree.toString()), tree.toString()).apply();
    }

    synchronized void remove(Context context, String id) {
        roots(context).edit().remove(id).apply();
        files.clear();
    }

    private String revision(Cursor cursor) {
        return cursor.getString(0) + "/" + cursor.getString(1) + "/" + cursor.getLong(3) + "/" + cursor.getLong(4);
    }

    private static Cursor query(ContentResolver resolver, Uri uri) throws IOException {
        Cursor cursor = resolver.query(uri, COLUMNS, null, null, null);
        if (cursor == null) throw new IOException();
        if (cursor.getExtras().getBoolean(DocumentsContract.EXTRA_LOADING, false)) {
            cursor.close();
            throw new IOException();
        }
        return cursor;
    }

    private byte[] scan(Context context) throws Exception {
        ContentResolver resolver = context.getContentResolver();
        Map<String, Uri> next = new HashMap<>();
        JSONArray libraries = new JSONArray();
        JSONArray rows = new JSONArray();
        for (Map.Entry<String, ?> entry : roots(context).getAll().entrySet()) {
            Uri tree = Uri.parse(entry.getValue().toString());
            String root = entry.getKey();
            JSONObject meta = new JSONObject().put("id", root).put("label", "字幕库 " + root.substring(0, 6));
            libraries.put(meta);
            Map<String, Uri> found = new HashMap<>();
            JSONArray current = new JSONArray();
            try {
                String id = DocumentsContract.getTreeDocumentId(tree);
                try (Cursor cursor = query(resolver, DocumentsContract.buildDocumentUriUsingTree(tree, id))) {
                    if (!cursor.moveToFirst()) throw new IOException();
                    meta.put("label", cursor.getString(1));
                }
                ArrayDeque<String[]> pending = new ArrayDeque<>();
                HashSet<String> visited = new HashSet<>();
                pending.add(new String[]{id, ""});
                while (!pending.isEmpty()) {
                    String[] parent = pending.remove();
                    if (!visited.add(parent[0])) continue;
                    Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parent[0]);
                    try (Cursor cursor = query(resolver, children)) {
                        while (cursor.moveToNext()) {
                            String child = cursor.getString(0);
                            String name = cursor.getString(1);
                            if (name == null || child == null) continue;
                            if (Document.MIME_TYPE_DIR.equals(cursor.getString(2))) {
                                pending.add(new String[]{child, parent[1].isEmpty() ? name : parent[1] + "/" + name});
                            } else if (TEXT.matcher(name).find()) {
                                String fileKey = key(tree.getAuthority() + "/" + child);
                                if (next.containsKey(fileKey) || found.containsKey(fileKey)) continue;
                                found.put(fileKey, DocumentsContract.buildDocumentUriUsingTree(tree, child));
                                current.put(new JSONObject().put("key", fileKey).put("root", root).put("folder", parent[1])
                                    .put("name", name).put("size", cursor.getLong(3)).put("revision", key(revision(cursor))));
                            }
                        }
                    }
                }
                next.putAll(found);
                for (int i = 0; i < current.length(); i++) rows.put(current.get(i));
            } catch (Exception error) {
                meta.put("error", "无法完整读取，请刷新或重新授权");
            }
        }
        byte[] data = new JSONObject().put("roots", libraries).put("rows", rows).toString().getBytes(StandardCharsets.UTF_8);
        files.clear();
        files.putAll(next);
        return data;
    }

    private void send(NodeJS bridge, String token, String data, String status) throws Exception {
        JSONObject event = new JSONObject().put("event", "subtitle-finder:library-data")
            .put("payload", new JSONArray().put(token).put(data).put(status).toString());
        if (!bridge.SendEventMessage(event)) throw new IOException();
    }

    synchronized void respond(Context context, NodeJS bridge, String token, String fileKey, String expected) throws Exception {
        if (!token.matches("[0-9a-f]{32}")) throw new IOException();
        try {
            InputStream stream;
            if (fileKey.isEmpty()) {
                stream = new ByteArrayInputStream(scan(context));
            } else {
                Uri file = files.get(fileKey);
                if (file == null) throw new IOException();
                ContentResolver resolver = context.getContentResolver();
                try (Cursor cursor = query(resolver, file)) {
                    if (!cursor.moveToFirst() || !expected.equals(key(revision(cursor))) || cursor.getLong(3) > MAX) throw new IOException();
                }
                stream = resolver.openInputStream(file);
            }
            try (InputStream input = stream) {
                byte[] block = new byte[32768];
                int n, total = 0;
                while ((n = input.read(block)) != -1) {
                    total += n;
                    if (!fileKey.isEmpty() && total > MAX) throw new IOException();
                    send(bridge, token, Base64.encodeToString(block, 0, n, Base64.NO_WRAP), "");
                }
            }
            send(bridge, token, "", "ok");
        } catch (Exception error) {
            send(bridge, token, "", "error");
        }
    }
}
