"""окно Qt для обычного интерфейса FlowEngine"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import sys

from platformdirs import user_data_path


def _data_dir(explicit: Path | None) -> Path:
    configured = os.environ.get("FLOWENGINE_CONFIG_DIR")
    if explicit is not None:
        path = explicit
    elif configured:
        path = Path(configured)
    elif getattr(sys, "frozen", False):
        path = user_data_path("flowengine", appauthor=False)
    else:
        path = Path(__file__).resolve().parent.parent / "personal-data"
    return path.expanduser().resolve()


def main():
    parser = argparse.ArgumentParser(description="Окно FlowEngine")
    parser.add_argument("--real", action="store_true", help="подключиться к оборудованию")
    parser.add_argument("--data-dir", type=Path, help="каталог профилей, процедур и журналов")
    args = parser.parse_args()
    data = _data_dir(args.data_dir)
    data.mkdir(parents=True, exist_ok=True)
    log_stream = (data / "desktop.log").open("a", encoding="utf-8", buffering=1)
    sys.stdout = log_stream
    sys.stderr = log_stream
    os.environ["FLOWENGINE_CONFIG_DIR"] = str(data)
    from PySide6.QtCore import QTimer, QUrl, QLockFile, Qt
    from PySide6.QtGui import QColor
    from PySide6.QtWidgets import QApplication, QLabel, QMainWindow, QMessageBox, QVBoxLayout, QWidget, QPushButton, QFileDialog
    from PySide6.QtWebEngineCore import QWebEnginePage
    from PySide6.QtWebEngineWidgets import QWebEngineView
    from flowengine.desktop_session import DesktopSession

    app = QApplication(sys.argv)
    app.setApplicationName("FlowEngine Personal")
    lock = QLockFile(str(data / "desktop.lock"))
    lock.setStaleLockTime(0)
    if not lock.tryLock(0):
        QMessageBox.information(None, "FlowEngine", "FlowEngine Personal уже запущен. Откройте существующее окно.")
        return
    session = DesktopSession(data, mock=not args.real)

    def is_session_url(url):
        return url.scheme() == "http" and url.host() == "127.0.0.1" and url.port() == session.port

    class LocalPage(QWebEnginePage):
        def acceptNavigationRequest(self, url, navigation_type, is_main_frame):
            address = url.toString()
            return address == "about:blank" or address.startswith("blob:" + session.url + "/") or is_session_url(url)

    class Window(QMainWindow):
        def __init__(self):
            super().__init__()
            self.setWindowTitle("FlowEngine Personal — " + ("оборудование" if args.real else "симулятор"))
            available = app.primaryScreen().availableGeometry()
            self.resize(min(1440, available.width()), min(900, available.height()))
            self.setMinimumSize(1000, 680)
            self.setStyleSheet("background:#181b20;color:#eeeeef;font-size:14px;")
            box = QWidget()
            layout = QVBoxLayout(box)
            layout.setContentsMargins(0, 0, 0, 0)
            self.notice = QLabel("   Запускаем FlowEngine…")
            self.notice.setMinimumHeight(42)
            layout.addWidget(self.notice)
            self.recover = QPushButton("Открыть заводской профиль")
            self.recover.hide()
            self.recover.clicked.connect(self.recover_default)
            layout.addWidget(self.recover)
            self.auxiliary_windows = {}
            self.view = self.make_view(self)
            self.view.page().profile().downloadRequested.connect(self.save_download)
            layout.addWidget(self.view)
            self.setCentralWidget(box)
            self.generation = 0
            self.timer = QTimer(self)
            self.timer.timeout.connect(self.update_session)
            self.timer.start(200)

        def make_view(self, parent):
            view = QWebEngineView(parent)
            page = LocalPage(view)
            page.setBackgroundColor(QColor("#181b20"))
            page.newWindowRequested.connect(self.open_auxiliary)
            view.setPage(page)
            return view

        def open_auxiliary(self, request):
            if not request.isUserInitiated() or not is_session_url(request.requestedUrl()):
                return
            window = QMainWindow(self, Qt.WindowType.Window)
            window.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
            window.resize(min(1000, self.width()), min(720, self.height()))
            view = self.make_view(window)
            view.titleChanged.connect(window.setWindowTitle)
            view.page().windowCloseRequested.connect(window.close)
            window.setCentralWidget(view)
            key = id(window)
            self.auxiliary_windows[key] = window
            window.destroyed.connect(lambda: self.auxiliary_windows.pop(key, None))
            request.openIn(view.page())
            window.show()

        def save_download(self, download):
            filename, _ = QFileDialog.getSaveFileName(self, "Сохранить файл", str(data / download.downloadFileName()))
            if filename:
                path = Path(filename)
                download.setDownloadDirectory(str(path.parent))
                download.setDownloadFileName(path.name)
                download.accept()
            else:
                download.cancel()

        def update_session(self):
            if session.error:
                self.notice.setText("   " + session.error)
                self.notice.show()
                self.recover.setVisible(not session.thread.is_alive())
            elif session.ready and session.generation != self.generation:
                url = self.view.url()
                self.generation = session.generation
                self.view.setUrl(url if is_session_url(url) else QUrl(session.url + "/config"))
                for window in self.auxiliary_windows.values():
                    window.centralWidget().reload()
                self.notice.hide()
                self.recover.hide()
            elif not session.ready:
                self.notice.setText("   Применяем профиль…" if self.generation else "   Запускаем FlowEngine…")
                self.notice.show()

        def recover_default(self):
            import threading
            if session.thread.is_alive():
                return
            session.profile = "default"
            session.error = ""
            session.pending = None
            session.thread = threading.Thread(target=session.run, daemon=True)
            self.recover.hide()
            session.thread.start()

        def closeEvent(self, event):
            try:
                session.close()
            except Exception:
                QMessageBox.information(self, "Сеанс ещё активен", "Дождитесь завершения операции или остановите её кнопкой СТОП, затем закройте окно.")
                event.ignore()
                return
            self.timer.stop()
            for window in list(self.auxiliary_windows.values()):
                window.close()
            session.thread.join(timeout=8)
            event.accept()

    window = Window()
    window.show()
    session.thread.start()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
