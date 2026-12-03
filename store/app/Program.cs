using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace BcloudPortal
{
    internal static class Program
    {
        private const string StartUrl = "https://testmaster.bcloud.es.eu.org/index.html";
        private const string AllowedHost = "testmaster.bcloud.es.eu.org";

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [STAThread]
        private static void Main(string[] args)
        {
            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }

            string selfTestDir = null;
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (string.Equals(args[i], "--self-test", StringComparison.OrdinalIgnoreCase))
                {
                    selfTestDir = args[i + 1];
                    break;
                }
            }

            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += (s, e) => HandleFatal(selfTestDir, e.Exception);
            AppDomain.CurrentDomain.UnhandledException += (s, e) =>
                HandleFatal(selfTestDir, e.ExceptionObject as Exception ?? new Exception("Error no controlado"));

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new PortalForm(StartUrl, AllowedHost, selfTestDir));
        }

        private static void HandleFatal(string selfTestDir, Exception ex)
        {
            if (!string.IsNullOrEmpty(selfTestDir))
            {
                try
                {
                    Directory.CreateDirectory(selfTestDir);
                    File.WriteAllText(Path.Combine(selfTestDir, "selftest-report.txt"), "FAIL: " + ex);
                }
                catch { }
                Environment.Exit(1);
            }
            MessageBox.Show(
                "Error iniciando bcloud portal:\n\n" + ex.Message,
                "bcloud portal",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
        }
    }

    internal sealed class PortalForm : Form
    {
        private readonly string _startUrl;
        private readonly string _allowedHost;
        private readonly string _selfTestDir;
        private readonly WebView2 _webView;
        private readonly Label _loadingLabel;
        private bool _selfTestCompleted;

        public PortalForm(string startUrl, string allowedHost, string selfTestDir)
        {
            _startUrl = startUrl;
            _allowedHost = allowedHost;
            _selfTestDir = selfTestDir;

            Text = "bcloud portal";
            BackColor = Color.FromArgb(17, 17, 17);
            Size = new Size(1280, 820);
            MinimumSize = new Size(420, 520);
            StartPosition = FormStartPosition.CenterScreen;

            LoadWindowIcon();

            _loadingLabel = new Label
            {
                Text = "Cargando bcloud portal...",
                ForeColor = Color.FromArgb(226, 232, 240),
                BackColor = Color.FromArgb(17, 17, 17),
                Font = new Font("Segoe UI", 12f, FontStyle.Regular),
                TextAlign = ContentAlignment.MiddleCenter,
                Dock = DockStyle.Fill
            };

            _webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.FromArgb(17, 17, 17),
                Visible = false
            };

            Controls.Add(_webView);
            Controls.Add(_loadingLabel);

            Shown += async (s, e) => await InitializeWebViewAsync();
        }

        private void LoadWindowIcon()
        {
            try
            {
                string iconPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "Assets", "Square44x44Logo.png");
                if (File.Exists(iconPath))
                {
                    using (var bmp = new Bitmap(iconPath))
                    {
                        Icon = Icon.FromHandle(bmp.GetHicon());
                    }
                }
            }
            catch { }
        }

        private async Task InitializeWebViewAsync()
        {
            if (!string.IsNullOrEmpty(_selfTestDir))
            {
                StartSelfTestWatchdog();
            }

            try
            {
                string userDataFolder = string.IsNullOrEmpty(_selfTestDir)
                    ? Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "bcloud-portal",
                        "WebView2")
                    : Path.Combine(_selfTestDir, "webview2-profile");

                Directory.CreateDirectory(userDataFolder);

                var env = await CoreWebView2Environment.CreateAsync(null, userDataFolder);
                await _webView.EnsureCoreWebView2Async(env);

                _webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
                _webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = true;
                _webView.CoreWebView2.Settings.AreDevToolsEnabled = true;
                _webView.CoreWebView2.Settings.IsZoomControlEnabled = true;

                _webView.CoreWebView2.NewWindowRequested += OnNewWindowRequested;
                _webView.CoreWebView2.NavigationCompleted += OnNavigationCompleted;

                if (!string.IsNullOrEmpty(_selfTestDir))
                {
                    string bypassToken = Environment.GetEnvironmentVariable("CF_LAB_BYPASS");
                    if (!string.IsNullOrWhiteSpace(bypassToken))
                    {
                        var cookie = _webView.CoreWebView2.CookieManager.CreateCookie(
                            "cf_lab_bypass",
                            bypassToken.Trim(),
                            _allowedHost,
                            "/");
                        cookie.IsSecure = true;
                        _webView.CoreWebView2.CookieManager.AddOrUpdateCookie(cookie);
                    }
                }

                _webView.CoreWebView2.Navigate(_startUrl);
            }
            catch (WebView2RuntimeNotFoundException)
            {
                FailOrNotify("No se detectó Microsoft Edge WebView2 Runtime en este equipo. Instálalo desde Microsoft Edge.");
            }
            catch (Exception ex)
            {
                FailOrNotify("Error inicializando Edge WebView2: " + ex.Message);
            }
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            Uri targetUri;
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out targetUri)) return;

            if (string.Equals(targetUri.Host, _allowedHost, StringComparison.OrdinalIgnoreCase))
            {
                e.Handled = true;
                _webView.CoreWebView2.Navigate(e.Uri);
            }
            else if (targetUri.Scheme == Uri.UriSchemeHttp || targetUri.Scheme == Uri.UriSchemeHttps)
            {
                e.Handled = true;
                try
                {
                    Process.Start(new ProcessStartInfo(e.Uri) { UseShellExecute = true });
                }
                catch { }
            }
        }

        private async void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (e.IsSuccess)
            {
                _webView.Visible = true;
                _loadingLabel.Visible = false;
            }
            else if (string.IsNullOrEmpty(_selfTestDir))
            {
                _loadingLabel.Text = "Sin conexión o error cargando el portal (" + e.WebErrorStatus + "). Pulsa F5 para reintentar.";
                _loadingLabel.Visible = true;
            }

            if (string.IsNullOrEmpty(_selfTestDir) || _selfTestCompleted) return;
            _selfTestCompleted = true;

            Directory.CreateDirectory(_selfTestDir);
            string reportPath = Path.Combine(_selfTestDir, "selftest-report.txt");

            if (!e.IsSuccess)
            {
                File.WriteAllText(reportPath, "FAIL: NavigationCompleted devolvió " + e.WebErrorStatus);
                Environment.ExitCode = 1;
                Close();
                return;
            }

            try
            {
                await Task.Delay(3500);

                string urlRaw = await _webView.CoreWebView2.ExecuteScriptAsync("location.href");
                string titleRaw = await _webView.CoreWebView2.ExecuteScriptAsync("document.title");
                string textLenRaw = await _webView.CoreWebView2.ExecuteScriptAsync(
                    "(document.body && document.body.innerText) ? document.body.innerText.trim().length : 0");
                string pwaCapsRaw = await _webView.CoreWebView2.ExecuteScriptAsync(
                    "('serviceWorker' in navigator) && (typeof window.localStorage !== 'undefined')");

                string screenshotPath = Path.Combine(_selfTestDir, "screenshot.png");
                using (var fs = File.Create(screenshotPath))
                {
                    await _webView.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, fs);
                }

                int textLen = 0;
                int.TryParse(textLenRaw, out textLen);
                bool hasPwaCaps = string.Equals(pwaCapsRaw, "true", StringComparison.OrdinalIgnoreCase);
                bool isCfChallenge = titleRaw != null && titleRaw.IndexOf("Just a moment", StringComparison.OrdinalIgnoreCase) >= 0;
                bool passed = textLen >= 30 && hasPwaCaps && !isCfChallenge;

                string report =
                    "RESULT=" + (passed ? "PASS" : "FAIL") + Environment.NewLine +
                    "URL=" + urlRaw + Environment.NewLine +
                    "TITLE=" + titleRaw + Environment.NewLine +
                    "DOM_TEXT_LENGTH=" + textLen + Environment.NewLine +
                    "SW_AND_LOCALSTORAGE=" + pwaCapsRaw + Environment.NewLine +
                    "CLOUDFLARE_CHALLENGE=" + isCfChallenge + Environment.NewLine +
                    "SCREENSHOT=" + screenshotPath;

                File.WriteAllText(reportPath, report);
                Environment.ExitCode = passed ? 0 : 1;
            }
            catch (Exception ex)
            {
                File.WriteAllText(reportPath, "FAIL: Excepción en autodiagnóstico: " + ex);
                Environment.ExitCode = 1;
            }
            finally
            {
                Close();
            }
        }

        private void StartSelfTestWatchdog()
        {
            var timer = new Timer { Interval = 45000 };
            timer.Tick += (s, e) =>
            {
                timer.Stop();
                if (_selfTestCompleted) return;
                _selfTestCompleted = true;
                try
                {
                    Directory.CreateDirectory(_selfTestDir);
                    File.WriteAllText(
                        Path.Combine(_selfTestDir, "selftest-report.txt"),
                        "FAIL: Timeout de 45s esperando a que cargue " + _startUrl);
                }
                catch { }
                Environment.ExitCode = 1;
                Close();
            };
            timer.Start();
        }

        private void FailOrNotify(string msg)
        {
            if (!string.IsNullOrEmpty(_selfTestDir))
            {
                Directory.CreateDirectory(_selfTestDir);
                File.WriteAllText(Path.Combine(_selfTestDir, "selftest-report.txt"), "FAIL: " + msg);
                Environment.ExitCode = 1;
                Close();
                return;
            }
            _loadingLabel.Text = msg;
            _loadingLabel.Visible = true;
        }
    }
}
