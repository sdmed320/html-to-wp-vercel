// api/convert.js
const fs = require("fs-extra");
const path = require("path");
const AdmZip = require("adm-zip");
const formidable = require("formidable");
const mime = require("mime-types");

module.exports = async (req, res) => {
  if (req.method === "GET") {
    return res.status(200).send(
      `<html><body>
        <h3>HTML→WP Converter (POST only)</h3>
        <form method="post" enctype="multipart/form-data">
          <input type="file" name="site" />
          <button type="submit">Upload & Convert</button>
        </form>
      </body></html>`
    );
  }

  if (req.method !== "POST") {
    return res.status(405).send("Only POST allowed");
  }

  try {
    // parse multipart
    const form = formidable({ multiples: false, uploadDir: "/tmp", keepExtensions: true, maxFileSize: 200 * 1024 * 1024 });
    const parsed = await new Promise((resolve, reject) => {
      form.parse(req, (err, fields, files) => {
        if (err) return reject(err);
        resolve({ fields, files });
      });
    });

    const file = parsed.files.site || parsed.files.file || Object.values(parsed.files)[0];
    if (!file) return res.status(400).send("No file uploaded. Field name should be 'site' or 'file'");

    const ts = Date.now().toString();
    const tmpExtract = path.join("/tmp", "extract-" + ts);
    const tmpTheme = path.join("/tmp", "theme-" + ts);
    await fs.ensureDir(tmpExtract);
    await fs.ensureDir(tmpTheme);

    // unzip uploaded zip
    const zip = new AdmZip(file.path);
    zip.extractAllTo(tmpExtract, true);

    // find all html files (recursive)
    const walk = (dir) => {
      let results = [];
      const list = fs.readdirSync(dir);
      list.forEach((fileName) => {
        const fp = path.join(dir, fileName);
        const stat = fs.statSync(fp);
        if (stat && stat.isDirectory()) {
          results = results.concat(walk(fp));
        } else {
          results.push(fp);
        }
      });
      return results;
    };

    const allFiles = walk(tmpExtract);
    const htmlFiles = allFiles.filter(f => f.match(/\.html?$/i));

    // copy all assets into theme's assets folder preserving paths
    const assetsDir = path.join(tmpTheme, "assets");
    await fs.ensureDir(assetsDir);

    // copy everything as assets (we'll reference assets from template)
    await fs.copy(tmpExtract, assetsDir);

    // create style.css required header for WP theme
    const cssHeader = `/*
Theme Name: Converted Theme
Theme URI: https://your-site.example
Author: Auto Converter
Description: Converted from HTML/Angular (generated)
Version: 1.0
*/\n`;
    await fs.writeFile(path.join(tmpTheme, "style.css"), cssHeader, "utf8");

    // create header.php and footer.php
    // we'll use the <head> content from the main html if available
    const readFileSafe = p => { try { return fs.readFileSync(p, "utf8"); } catch(e){ return ""; } };
    let mainHtml = "";
    if (htmlFiles.length > 0) {
      mainHtml = readFileSafe(htmlFiles[0]);
    }

    const headMatch = mainHtml.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
    const bodyStart = mainHtml.match(/<body[^>]*>/i) ? mainHtml.match(/<body[^>]*>/i)[0] : "<body>";
    const headContent = headMatch ? headMatch[1] : "";
    const headerPhp = `<!doctype html>
<html <?php language_attributes(); ?>>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<?php wp_head(); ?>
${headContent}
</head>
${bodyStart}
<?php if (function_exists('wp_body_open')) { wp_body_open(); } ?>
`;
    const footerPhp = `<?php wp_footer(); ?>
</body></html>`;

    await fs.writeFile(path.join(tmpTheme, "header.php"), headerPhp, "utf8");
    await fs.writeFile(path.join(tmpTheme, "footer.php"), footerPhp, "utf8");
    await fs.writeFile(path.join(tmpTheme, "functions.php"), "<?php // Converted theme functions\n", "utf8");

    // For each HTML file create a corresponding .php template (page-*.php)
    const makePhpFromHtml = (htmlPath, nameIndex) => {
      let html = readFileSafe(htmlPath);
      // remove head tag content and replace header/footer
      html = html.replace(/<head[^>]*>[\s\S]*?<\/head>/i, "");
      // Replace absolute asset links to point to assets folder inside theme
      // This is a best-effort simple replacement:
      html = html.replace(/(src|href)=["']([^"']+)["']/g, (m, attr, val) => {
        // ignore links that are absolute (http) or anchors or mailto
        if (val.match(/^https?:\/\//i) || val.startsWith("#") || val.startsWith("mailto:")) return m;
        // normalize leading slash
        let newVal = val.replace(/^\//, "");
        // point to theme directory: <?php echo get_template_directory_uri(); ?>/assets/...
        newVal = `<?php echo get_template_directory_uri(); ?>/assets/${newVal}`;
        return `${attr}="${newVal}"`;
      });

      // wrap with WP header/footer
      const phpContent = `<?php /* Template Name: Converted ${nameIndex} */ ?>
<?php get_header(); ?>
${html}
<?php get_footer(); ?>`;
      return phpContent;
    };

    // create index.php from first html (front page)
    if (htmlFiles.length > 0) {
      const indexPhp = makePhpFromHtml(htmlFiles[0], "Home");
      await fs.writeFile(path.join(tmpTheme, "index.php"), indexPhp, "utf8");
    } else {
      // fallback basic index
      await fs.writeFile(path.join(tmpTheme, "index.php"), `<?php get_header(); ?>\n<div class="wrap"><h1>Converted Theme</h1></div>\n<?php get_footer(); ?>`, "utf8");
    }

    // create page templates for other html files
    let count = 0;
    for (let f of htmlFiles.slice(1)) {
      count++;
      const baseName = path.basename(f, path.extname(f)).replace(/\W+/g, "-").toLowerCase() || `page${count}`;
      const php = makePhpFromHtml(f, baseName);
      await fs.writeFile(path.join(tmpTheme, `page-${baseName}.php`), php, "utf8");
    }

    // zip theme folder
    const outZipPath = path.join("/tmp", `converted-theme-${ts}.zip`);
    const outZip = new AdmZip();
    outZip.addLocalFolder(tmpTheme);
    outZip.writeZip(outZipPath);

    // stream zip to client
    const stat = await fs.stat(outZipPath);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename=wordpress-theme.zip`);
    res.setHeader("Content-Length", stat.size);
    const readStream = fs.createReadStream(outZipPath);
    readStream.pipe(res);

    // cleanup after stream ends
    readStream.on("close", async () => {
      try {
        await fs.remove(tmpExtract);
        await fs.remove(tmpTheme);
        await fs.unlink(file.path).catch(()=>{});
        await fs.unlink(outZipPath).catch(()=>{});
      } catch(e) { console.error("cleanup error", e); }
    });

  } catch (err) {
    console.error(err);
    res.status(500).send("Conversion error: " + (err && err.message ? err.message : String(err)));
  }
};
