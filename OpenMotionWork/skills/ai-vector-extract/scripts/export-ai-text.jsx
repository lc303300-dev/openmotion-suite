// 模板：由 dump-ai-text.ps1 注入 @@DOC@@ / @@OUT@@ 后通过 COM 执行。
// 也可手动在 AI 里跑——把两个占位符改成真实路径即可。
(function () {
  var TARGET = "@@DOC@@";
  var OUT = "@@OUT@@";

  var doc = null;
  for (var i = 0; i < app.documents.length; i++) {
    try {
      if (app.documents[i].fullName.fsName === TARGET) { doc = app.documents[i]; break; }
    } catch (e) {}
  }
  if (!doc) { doc = app.open(new File(TARGET)); }

  var L = [];
  L.push("# document\t" + doc.name);
  L.push("# units\tpt");
  for (var a = 0; a < doc.artboards.length; a++) {
    var r = doc.artboards[a].artboardRect;
    L.push("# board\t" + (a + 1) + "\t" + doc.artboards[a].name +
           "\t" + r[0] + "\t" + r[1] + "\t" + r[2] + "\t" + r[3]);
  }

  L.push(["artboard", "contents", "fontFamily", "fontStyle", "fontName",
          "size", "tracking", "leading", "hscale", "vscale",
          "left", "top", "right", "bottom", "w", "h", "rotation",
          "mA", "mB", "mC", "mD", "mTX", "mTY"].join("\t"));

  function clean(s) { return String(s).replace(/[\t\r\n]+/g, " "); }
  function inBoard(b, rect) {
    var cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
    return cx >= rect[0] && cx <= rect[2] && cy <= rect[1] && cy >= rect[3];
  }
  function boardIndex(b) {
    for (var i = 0; i < doc.artboards.length; i++) {
      if (inBoard(b, doc.artboards[i].artboardRect)) return i + 1;
    }
    return 0;
  }

  var frames = doc.textFrames, n = 0;
  for (var i = 0; i < frames.length; i++) {
    var tf = frames[i];
    var gb = tf.geometricBounds;
    var ca = tf.textRange.characterAttributes;
    var font = ca.textFont;
    var m = tf.matrix;
    L.push([
      boardIndex(gb), clean(tf.contents),
      clean(font ? font.family : "?"), clean(font ? font.style : "?"), clean(font ? font.name : "?"),
      ca.size, ca.tracking, ca.leading, ca.horizontalScale, ca.verticalScale,
      gb[0], gb[1], gb[2], gb[3], (gb[2] - gb[0]), (gb[1] - gb[3]), tf.rotation,
      m.mValueA, m.mValueB, m.mValueC, m.mValueD, m.mValueTX, m.mValueTY
    ].join("\t"));
    n++;
  }

  var out = new File(OUT);
  out.encoding = "UTF-8";
  out.open("w");
  out.write(L.join("\n"));
  out.close();

  return "OK:" + n + ":" + OUT;
})();
