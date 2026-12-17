// The app's own words in other languages. English strings are the keys, so anything not yet translated stays readable
// in English rather than showing a code. These translations were written without native speakers' review: see docs/verification.md.

import { MORE_LANGUAGES } from './i18n-more';

export const LANGUAGES: Array<{ code: string; name: string }> = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' },
  { code: 'it', name: 'Italiano' },
  { code: 'pt', name: 'Português (Brasil)' },
  { code: 'ja', name: '日本語' },
  { code: 'zh', name: '简体中文' },
  { code: 'ko', name: '한국어' },
  { code: 'nl', name: 'Nederlands' },
  { code: 'pl', name: 'Polski' },
  { code: 'ru', name: 'Русский' },
  ...MORE_LANGUAGES.map(({ code, name }) => ({ code, name })),
];

const ORDER = ['es', 'fr', 'de', 'it', 'pt', 'ja', 'zh', 'ko', 'nl', 'pl', 'ru'];

// English, then each language in the order above.
const TABLE: Array<[string, ...string[]]> = [
  // The tool rail
  ['My tools', 'Mis herramientas', 'Mes outils', 'Meine Werkzeuge', 'I miei strumenti', 'Minhas ferramentas', 'マイツール', '我的工具', '내 도구', 'Mijn gereedschap', 'Moje narzędzia', 'Мои инструменты'],
  ['Organize', 'Organizar', 'Organiser', 'Organisieren', 'Organizza', 'Organizar', '整理', '整理', '구성', 'Ordenen', 'Organizuj', 'Упорядочить'],
  ['Edit', 'Editar', 'Modifier', 'Bearbeiten', 'Modifica', 'Editar', '編集', '编辑', '편집', 'Bewerken', 'Edytuj', 'Правка'],
  ['Comment', 'Comentar', 'Commenter', 'Kommentieren', 'Commenta', 'Comentar', 'コメント', '注释', '주석', 'Opmerking', 'Komentarz', 'Комментарий'],
  ['Forms', 'Formularios', 'Formulaires', 'Formulare', 'Moduli', 'Formulários', 'フォーム', '表单', '양식', 'Formulieren', 'Formularze', 'Формы'],
  ['Sign', 'Firmar', 'Signer', 'Signieren', 'Firma', 'Assinar', '署名', '签名', '서명', 'Ondertekenen', 'Podpisz', 'Подписать'],
  ['Protect', 'Proteger', 'Protéger', 'Schützen', 'Proteggi', 'Proteger', '保護', '保护', '보호', 'Beveiligen', 'Chroń', 'Защита'],
  ['Convert', 'Convertir', 'Convertir', 'Konvertieren', 'Converti', 'Converter', '変換', '转换', '변환', 'Converteren', 'Konwertuj', 'Преобразовать'],
  ['OCR', 'OCR', 'OCR', 'OCR', 'OCR', 'OCR', 'OCR', 'OCR', 'OCR', 'OCR', 'OCR', 'Распознавание'],
  ['Optimize', 'Optimizar', 'Optimiser', 'Optimieren', 'Ottimizza', 'Otimizar', '最適化', '优化', '최적화', 'Optimaliseren', 'Optymalizuj', 'Оптимизация'],
  ['Standards', 'Normas', 'Normes', 'Standards', 'Standard', 'Padrões', '規格', '标准', '표준', 'Standaarden', 'Standardy', 'Стандарты'],
  ['Accessibility', 'Accesibilidad', 'Accessibilité', 'Barrierefreiheit', 'Accessibilità', 'Acessibilidade', 'アクセシビリティ', '辅助功能', '접근성', 'Toegankelijkheid', 'Ułatwienia dostępu', 'Специальные возможности'],
  ['Print', 'Imprimir', 'Imprimer', 'Drucken', 'Stampa', 'Imprimir', '印刷', '打印', '인쇄', 'Afdrukken', 'Drukuj', 'Печать'],
  ['Measure', 'Medir', 'Mesurer', 'Messen', 'Misura', 'Medir', '計測', '测量', '측정', 'Meten', 'Pomiar', 'Измерение'],
  ['Compare', 'Comparar', 'Comparer', 'Vergleichen', 'Confronta', 'Comparar', '比較', '比较', '비교', 'Vergelijken', 'Porównaj', 'Сравнение'],
  ['Search', 'Buscar', 'Rechercher', 'Suchen', 'Cerca', 'Pesquisar', '検索', '搜索', '검색', 'Zoeken', 'Szukaj', 'Поиск'],
  ['Portfolio', 'Portafolio', 'Portfolio', 'Portfolio', 'Portfolio', 'Portfólio', 'ポートフォリオ', '文件包', '포트폴리오', 'Portfolio', 'Portfolio', 'Портфолио'],
  ['Automate', 'Automatizar', 'Automatiser', 'Automatisieren', 'Automatizza', 'Automatizar', '自動化', '自动化', '자동화', 'Automatiseren', 'Automatyzuj', 'Автоматизация'],
  ['Document', 'Documento', 'Document', 'Dokument', 'Documento', 'Documento', '文書', '文档', '문서', 'Document', 'Dokument', 'Документ'],
  ['Share', 'Compartir', 'Partager', 'Teilen', 'Condividi', 'Compartilhar', '共有', '共享', '공유', 'Delen', 'Udostępnij', 'Поделиться'],
  // Side panels
  ['Pages', 'Páginas', 'Pages', 'Seiten', 'Pagine', 'Páginas', 'ページ', '页面', '페이지', 'Pagina’s', 'Strony', 'Страницы'],
  ['Bookmarks', 'Marcadores', 'Signets', 'Lesezeichen', 'Segnalibri', 'Marcadores', 'しおり', '书签', '책갈피', 'Bladwijzers', 'Zakładki', 'Закладки'],
  ['Comments', 'Comentarios', 'Commentaires', 'Kommentare', 'Commenti', 'Comentários', 'コメント', '注释', '주석', 'Opmerkingen', 'Komentarze', 'Комментарии'],
  ['Attachments', 'Adjuntos', 'Pièces jointes', 'Anhänge', 'Allegati', 'Anexos', '添付ファイル', '附件', '첨부 파일', 'Bijlagen', 'Załączniki', 'Вложения'],
  ['Layers', 'Capas', 'Calques', 'Ebenen', 'Livelli', 'Camadas', 'レイヤー', '图层', '레이어', 'Lagen', 'Warstwy', 'Слои'],
  ['Form fields', 'Campos de formulario', 'Champs de formulaire', 'Formularfelder', 'Campi modulo', 'Campos de formulário', 'フォームフィールド', '表单域', '양식 필드', 'Formuliervelden', 'Pola formularza', 'Поля формы'],
  ['Signatures', 'Firmas', 'Signatures', 'Signaturen', 'Firme', 'Assinaturas', '署名', '签名', '서명', 'Handtekeningen', 'Podpisy', 'Подписи'],
  ['Tags', 'Etiquetas', 'Balises', 'Tags', 'Tag', 'Tags', 'タグ', '标签', '태그', 'Labels', 'Znaczniki', 'Теги'],
  ['Destinations', 'Destinos', 'Destinations', 'Ziele', 'Destinazioni', 'Destinos', 'リンク先', '目标', '대상', 'Bestemmingen', 'Miejsca docelowe', 'Назначения'],
  ['Side panels', 'Paneles laterales', 'Panneaux latéraux', 'Seitenleisten', 'Pannelli laterali', 'Painéis laterais', 'サイドパネル', '侧面板', '측면 패널', 'Zijpanelen', 'Panele boczne', 'Боковые панели'],
  ['Tools', 'Herramientas', 'Outils', 'Werkzeuge', 'Strumenti', 'Ferramentas', 'ツール', '工具', '도구', 'Gereedschap', 'Narzędzia', 'Инструменты'],
  // The toolbar
  ['Open (Ctrl+O)', 'Abrir (Ctrl+O)', 'Ouvrir (Ctrl+O)', 'Öffnen (Strg+O)', 'Apri (Ctrl+O)', 'Abrir (Ctrl+O)', '開く (Ctrl+O)', '打开 (Ctrl+O)', '열기 (Ctrl+O)', 'Openen (Ctrl+O)', 'Otwórz (Ctrl+O)', 'Открыть (Ctrl+O)'],
  ['Open a file', 'Abrir un archivo', 'Ouvrir un fichier', 'Datei öffnen', 'Apri un file', 'Abrir um arquivo', 'ファイルを開く', '打开文件', '파일 열기', 'Een bestand openen', 'Otwórz plik', 'Открыть файл'],
  ['Open documents', 'Documentos abiertos', 'Documents ouverts', 'Geöffnete Dokumente', 'Documenti aperti', 'Documentos abertos', '開いている文書', '打开的文档', '열린 문서', 'Geopende documenten', 'Otwarte dokumenty', 'Открытые документы'],
  ['Open', 'Abrir', 'Ouvrir', 'Öffnen', 'Apri', 'Abrir', '開く', '打开', '열기', 'Openen', 'Otwórz', 'Открыть'],
  ['Save (Ctrl+S)', 'Guardar (Ctrl+S)', 'Enregistrer (Ctrl+S)', 'Speichern (Strg+S)', 'Salva (Ctrl+S)', 'Salvar (Ctrl+S)', '保存 (Ctrl+S)', '保存 (Ctrl+S)', '저장 (Ctrl+S)', 'Opslaan (Ctrl+S)', 'Zapisz (Ctrl+S)', 'Сохранить (Ctrl+S)'],
  ['Save', 'Guardar', 'Enregistrer', 'Speichern', 'Salva', 'Salvar', '保存', '保存', '저장', 'Opslaan', 'Zapisz', 'Сохранить'],
  ['Save a copy', 'Guardar una copia', 'Enregistrer une copie', 'Kopie speichern', 'Salva una copia', 'Salvar uma cópia', 'コピーを保存', '保存副本', '사본 저장', 'Een kopie opslaan', 'Zapisz kopię', 'Сохранить копию'],
  ['Print (Ctrl+P)', 'Imprimir (Ctrl+P)', 'Imprimer (Ctrl+P)', 'Drucken (Strg+P)', 'Stampa (Ctrl+P)', 'Imprimir (Ctrl+P)', '印刷 (Ctrl+P)', '打印 (Ctrl+P)', '인쇄 (Ctrl+P)', 'Afdrukken (Ctrl+P)', 'Drukuj (Ctrl+P)', 'Печать (Ctrl+P)'],
  ['Undo (Ctrl+Z)', 'Deshacer (Ctrl+Z)', 'Annuler (Ctrl+Z)', 'Rückgängig (Strg+Z)', 'Annulla (Ctrl+Z)', 'Desfazer (Ctrl+Z)', '元に戻す (Ctrl+Z)', '撤销 (Ctrl+Z)', '실행 취소 (Ctrl+Z)', 'Ongedaan maken (Ctrl+Z)', 'Cofnij (Ctrl+Z)', 'Отменить (Ctrl+Z)'],
  ['Undo', 'Deshacer', 'Annuler', 'Rückgängig', 'Annulla', 'Desfazer', '元に戻す', '撤销', '실행 취소', 'Ongedaan maken', 'Cofnij', 'Отменить'],
  ['Redo (Ctrl+Y)', 'Rehacer (Ctrl+Y)', 'Rétablir (Ctrl+Y)', 'Wiederholen (Strg+Y)', 'Ripeti (Ctrl+Y)', 'Refazer (Ctrl+Y)', 'やり直し (Ctrl+Y)', '重做 (Ctrl+Y)', '다시 실행 (Ctrl+Y)', 'Opnieuw (Ctrl+Y)', 'Ponów (Ctrl+Y)', 'Повторить (Ctrl+Y)'],
  ['Redo', 'Rehacer', 'Rétablir', 'Wiederholen', 'Ripeti', 'Refazer', 'やり直し', '重做', '다시 실행', 'Opnieuw', 'Ponów', 'Повторить'],
  ['Zoom in', 'Acercar', 'Zoom avant', 'Vergrößern', 'Ingrandisci', 'Ampliar', '拡大', '放大', '확대', 'Inzoomen', 'Powiększ', 'Увеличить'],
  ['Zoom out', 'Alejar', 'Zoom arrière', 'Verkleinern', 'Riduci', 'Reduzir', '縮小', '缩小', '축소', 'Uitzoomen', 'Pomniejsz', 'Уменьшить'],
  ['Zoom to an area', 'Acercar a una zona', 'Zoom sur une zone', 'Auf Bereich zoomen', 'Ingrandisci un\'area', 'Ampliar uma área', '範囲を拡大', '放大区域', '영역 확대', 'Inzoomen op een gebied', 'Powiększ obszar', 'Увеличить область'],
  ['Fit page width', 'Ajustar al ancho de página', 'Ajuster à la largeur de page', 'An Seitenbreite anpassen', 'Adatta alla larghezza', 'Ajustar à largura da página', 'ページ幅に合わせる', '适合页宽', '페이지 너비에 맞춤', 'Paginabreedte passend maken', 'Dopasuj do szerokości strony', 'По ширине страницы'],
  ['Fit width', 'Ajustar al ancho', 'Ajuster à la largeur', 'Breite anpassen', 'Adatta larghezza', 'Ajustar à largura', '幅に合わせる', '适合宽度', '너비에 맞춤', 'Breedte', 'Szerokość', 'По ширине'],
  ['Fit page', 'Ajustar a la página', 'Ajuster à la page', 'Ganze Seite', 'Adatta alla pagina', 'Ajustar à página', 'ページに合わせる', '适合页面', '페이지에 맞춤', 'Hele pagina', 'Cała strona', 'Страница целиком'],
  ['Actual size', 'Tamaño real', 'Taille réelle', 'Originalgröße', 'Dimensioni reali', 'Tamanho real', '実際のサイズ', '实际大小', '실제 크기', 'Ware grootte', 'Rzeczywisty rozmiar', 'Фактический размер'],
  ['Rotate view', 'Girar la vista', 'Faire pivoter la vue', 'Ansicht drehen', 'Ruota vista', 'Girar a visualização', '表示を回転', '旋转视图', '보기 회전', 'Weergave draaien', 'Obróć widok', 'Повернуть вид'],
  ['Two page view', 'Vista de dos páginas', 'Affichage deux pages', 'Zweiseitenansicht', 'Vista a due pagine', 'Visualização de duas páginas', '2ページ表示', '双页视图', '두 페이지 보기', 'Twee pagina’s weergeven', 'Widok dwóch stron', 'Просмотр двух страниц'],
  ['Two pages', 'Dos páginas', 'Deux pages', 'Zwei Seiten', 'Due pagine', 'Duas páginas', '2ページ', '双页', '두 페이지', 'Twee pagina’s', 'Dwie strony', 'Две страницы'],
  ['Reading mode', 'Modo de lectura', 'Mode lecture', 'Lesemodus', 'Modalità lettura', 'Modo de leitura', '閲覧モード', '阅读模式', '읽기 모드', 'Leesmodus', 'Tryb czytania', 'Режим чтения'],
  ['Larger text', 'Texto más grande', 'Texte plus grand', 'Größerer Text', 'Testo più grande', 'Texto maior', '文字を大きく', '放大文字', '글자 크게', 'Grotere tekst', 'Większy tekst', 'Крупнее'],
  ['Smaller text', 'Texto más pequeño', 'Texte plus petit', 'Kleinerer Text', 'Testo più piccolo', 'Texto menor', '文字を小さく', '缩小文字', '글자 작게', 'Kleinere tekst', 'Mniejszy tekst', 'Мельче'],
  ['Split view', 'Vista dividida', 'Vue fractionnée', 'Geteilte Ansicht', 'Vista divisa', 'Visualização dividida', '分割表示', '拆分视图', '분할 보기', 'Gesplitste weergave', 'Widok podzielony', 'Разделить вид'],
  ['Show rulers', 'Mostrar reglas', 'Afficher les règles', 'Lineale anzeigen', 'Mostra righelli', 'Mostrar réguas', '定規を表示', '显示标尺', '눈금자 표시', 'Linialen tonen', 'Pokaż linijki', 'Показать линейки'],
  ['Show a grid', 'Mostrar cuadrícula', 'Afficher une grille', 'Raster anzeigen', 'Mostra griglia', 'Mostrar grade', 'グリッドを表示', '显示网格', '격자 표시', 'Raster tonen', 'Pokaż siatkę', 'Показать сетку'],
  ['Present in full screen', 'Presentar a pantalla completa', 'Présenter en plein écran', 'Im Vollbild präsentieren', 'Presenta a schermo intero', 'Apresentar em tela cheia', 'フルスクリーンで表示', '全屏演示', '전체 화면으로 발표', 'Presenteren op volledig scherm', 'Prezentuj na pełnym ekranie', 'Показ на весь экран'],
  ['Read aloud from this page', 'Leer en voz alta desde esta página', 'Lire à voix haute à partir de cette page', 'Ab dieser Seite vorlesen', 'Leggi ad alta voce da questa pagina', 'Ler em voz alta a partir desta página', 'このページから読み上げ', '从此页朗读', '이 페이지부터 소리 내어 읽기', 'Voorlezen vanaf deze pagina', 'Czytaj na głos od tej strony', 'Читать вслух с этой страницы'],
  ['Pause reading', 'Pausar la lectura', 'Mettre la lecture en pause', 'Vorlesen anhalten', 'Metti in pausa la lettura', 'Pausar a leitura', '読み上げを一時停止', '暂停朗读', '읽기 일시 중지', 'Lezen onderbreken', 'Wstrzymaj czytanie', 'Приостановить чтение'],
  ['Resume reading', 'Reanudar la lectura', 'Reprendre la lecture', 'Vorlesen fortsetzen', 'Riprendi la lettura', 'Retomar a leitura', '読み上げを再開', '继续朗读', '읽기 다시 시작', 'Verder lezen', 'Wznów czytanie', 'Продолжить чтение'],
  ['Reading voice', 'Voz de lectura', 'Voix de lecture', 'Vorlesestimme', 'Voce di lettura', 'Voz de leitura', '読み上げの音声', '朗读语音', '읽기 음성', 'Leesstem', 'Głos czytania', 'Голос чтения'],
  ['Reading speed', 'Velocidad de lectura', 'Vitesse de lecture', 'Vorlesetempo', 'Velocità di lettura', 'Velocidade de leitura', '読み上げの速度', '朗读速度', '읽기 속도', 'Leessnelheid', 'Szybkość czytania', 'Скорость чтения'],
  ['Preferences', 'Preferencias', 'Préférences', 'Einstellungen', 'Preferenze', 'Preferências', '環境設定', '首选项', '환경 설정', 'Voorkeuren', 'Preferencje', 'Настройки'],
  ['Find a tool', 'Buscar una herramienta', 'Trouver un outil', 'Werkzeug suchen', 'Trova uno strumento', 'Encontrar uma ferramenta', 'ツールを探す', '查找工具', '도구 찾기', 'Een gereedschap zoeken', 'Znajdź narzędzie', 'Найти инструмент'],
  ['Find a tool or command', 'Buscar una herramienta o un comando', 'Trouver un outil ou une commande', 'Werkzeug oder Befehl suchen', 'Trova uno strumento o un comando', 'Encontrar uma ferramenta ou um comando', 'ツールまたはコマンドを探す', '查找工具或命令', '도구 또는 명령 찾기', 'Gereedschap of opdracht zoeken', 'Znajdź narzędzie lub polecenie', 'Найти инструмент или команду'],
  ['Find in document', 'Buscar en el documento', 'Rechercher dans le document', 'Im Dokument suchen', 'Trova nel documento', 'Localizar no documento', '文書内を検索', '在文档中查找', '문서에서 찾기', 'Zoeken in document', 'Znajdź w dokumencie', 'Найти в документе'],
  ['Close find', 'Cerrar la búsqueda', 'Fermer la recherche', 'Suche schließen', 'Chiudi ricerca', 'Fechar a pesquisa', '検索を閉じる', '关闭查找', '찾기 닫기', 'Zoeken sluiten', 'Zamknij wyszukiwanie', 'Закрыть поиск'],
  ['Next match', 'Siguiente coincidencia', 'Résultat suivant', 'Nächster Treffer', 'Risultato successivo', 'Próxima ocorrência', '次の一致', '下一个匹配项', '다음 항목', 'Volgende overeenkomst', 'Następne trafienie', 'Следующее совпадение'],
  ['Previous match', 'Coincidencia anterior', 'Résultat précédent', 'Vorheriger Treffer', 'Risultato precedente', 'Ocorrência anterior', '前の一致', '上一个匹配项', '이전 항목', 'Vorige overeenkomst', 'Poprzednie trafienie', 'Предыдущее совпадение'],
  ['Next page', 'Página siguiente', 'Page suivante', 'Nächste Seite', 'Pagina successiva', 'Próxima página', '次のページ', '下一页', '다음 페이지', 'Volgende pagina', 'Następna strona', 'Следующая страница'],
  ['Previous page', 'Página anterior', 'Page précédente', 'Vorherige Seite', 'Pagina precedente', 'Página anterior', '前のページ', '上一页', '이전 페이지', 'Vorige pagina', 'Poprzednia strona', 'Предыдущая страница'],
  ['Page number', 'Número de página', 'Numéro de page', 'Seitenzahl', 'Numero di pagina', 'Número da página', 'ページ番号', '页码', '페이지 번호', 'Paginanummer', 'Numer strony', 'Номер страницы'],
  ['Stop using this tool', 'Dejar de usar esta herramienta', 'Quitter cet outil', 'Werkzeug beenden', 'Smetti di usare questo strumento', 'Parar de usar esta ferramenta', 'このツールを終了', '停止使用此工具', '이 도구 사용 중지', 'Dit gereedschap niet meer gebruiken', 'Przestań używać tego narzędzia', 'Прекратить использование инструмента'],
  ['Results', 'Resultados', 'Résultats', 'Ergebnisse', 'Risultati', 'Resultados', '結果', '结果', '결과', 'Resultaten', 'Wyniki', 'Результаты'],
  // The start page
  ['Drop any PDF, Word, Excel, PowerPoint, image or text file here', 'Suelta aquí cualquier PDF, Word, Excel, PowerPoint, imagen o texto', 'Déposez ici un PDF, Word, Excel, PowerPoint, une image ou un texte', 'PDF, Word, Excel, PowerPoint, Bild oder Text hier ablegen', 'Trascina qui un PDF, Word, Excel, PowerPoint, un\'immagine o un testo', 'Solte aqui um PDF, Word, Excel, PowerPoint, imagem ou texto', 'PDF、Word、Excel、PowerPoint、画像、テキストをここにドロップ', '将 PDF、Word、Excel、PowerPoint、图像或文本文件拖放到此处', 'PDF, Word, Excel, PowerPoint, 이미지 또는 텍스트 파일을 여기에 놓으세요', 'Zet hier een PDF-, Word-, Excel-, PowerPoint-, afbeeldings- of tekstbestand neer', 'Upuść tutaj plik PDF, Word, Excel, PowerPoint, obraz lub tekst', 'Перетащите сюда файл PDF, Word, Excel, PowerPoint, изображение или текст'],
  ['What are you working on?', '¿En qué estás trabajando?', 'Sur quoi travaillez-vous ?', 'Woran arbeiten Sie?', 'A cosa stai lavorando?', 'No que você está trabalhando?', '何の作業をしますか？', '您在处理什么？', '어떤 작업을 하고 있나요?', 'Waar werkt u aan?', 'Nad czym pracujesz?', 'Над чем вы работаете?'],
  ['What do you want to do?', '¿Qué quieres hacer?', 'Que voulez-vous faire ?', 'Was möchten Sie tun?', 'Cosa vuoi fare?', 'O que você quer fazer?', '何をしますか？', '您想做什么？', '무엇을 하시겠습니까?', 'Wat wilt u doen?', 'Co chcesz zrobić?', 'Что вы хотите сделать?'],
  ['Common tasks', 'Tareas habituales', 'Tâches courantes', 'Häufige Aufgaben', 'Attività comuni', 'Tarefas comuns', 'よく使う作業', '常用任务', '자주 쓰는 작업', 'Veelvoorkomende taken', 'Typowe zadania', 'Частые задачи'],
  ['Recent', 'Recientes', 'Récents', 'Zuletzt verwendet', 'Recenti', 'Recentes', '最近使用したファイル', '最近', '최근', 'Recent', 'Ostatnie', 'Недавние'],
  ['Blank document', 'Documento en blanco', 'Document vierge', 'Leeres Dokument', 'Documento vuoto', 'Documento em branco', '空白の文書', '空白文档', '빈 문서', 'Leeg document', 'Pusty dokument', 'Пустой документ'],
  ['Combine files', 'Combinar archivos', 'Combiner des fichiers', 'Dateien zusammenführen', 'Unisci file', 'Combinar arquivos', 'ファイルを結合', '合并文件', '파일 결합', 'Bestanden combineren', 'Połącz pliki', 'Объединить файлы'],
  ['Join PDFs into one', 'Une varios PDF en uno', 'Réunir plusieurs PDF en un seul', 'Mehrere PDFs zu einem verbinden', 'Unisci più PDF in uno', 'Junte PDFs em um só', '複数の PDF を 1 つにまとめる', '将多个 PDF 合并为一个', '여러 PDF를 하나로 합치기', 'PDF’s samenvoegen tot één', 'Połącz pliki PDF w jeden', 'Объединить PDF в один'],
  ['Export to Word', 'Exportar a Word', 'Exporter vers Word', 'Nach Word exportieren', 'Esporta in Word', 'Exportar para o Word', 'Word に書き出す', '导出到 Word', 'Word로 내보내기', 'Exporteren naar Word', 'Eksportuj do programu Word', 'Экспорт в Word'],
  ['Editable .docx from a PDF', 'Un .docx editable a partir de un PDF', 'Un .docx modifiable à partir d\'un PDF', 'Bearbeitbare .docx aus einem PDF', 'Un .docx modificabile da un PDF', 'Um .docx editável a partir de um PDF', 'PDF から編集可能な .docx を作成', '从 PDF 生成可编辑的 .docx', 'PDF에서 편집 가능한 .docx 만들기', 'Bewerkbaar .docx uit een PDF', 'Edytowalny plik .docx z pliku PDF', 'Редактируемый .docx из PDF'],
  ['Fill and sign', 'Rellenar y firmar', 'Remplir et signer', 'Ausfüllen und signieren', 'Compila e firma', 'Preencher e assinar', '入力と署名', '填写并签名', '작성 및 서명', 'Invullen en ondertekenen', 'Wypełnij i podpisz', 'Заполнить и подписать'],
  ['Complete a form and add your name', 'Completa un formulario y añade tu nombre', 'Remplissez un formulaire et ajoutez votre nom', 'Formular ausfüllen und Namen hinzufügen', 'Compila un modulo e aggiungi il tuo nome', 'Preencha um formulário e adicione seu nome', 'フォームに入力して名前を追加', '填写表单并添加姓名', '양식을 작성하고 이름 추가', 'Vul een formulier in en voeg uw naam toe', 'Wypełnij formularz i dodaj swoje nazwisko', 'Заполните форму и добавьте своё имя'],
  ['Reduce file size', 'Reducir el tamaño', 'Réduire la taille', 'Dateigröße verringern', 'Riduci dimensioni', 'Reduzir o tamanho', 'ファイルサイズを縮小', '减小文件大小', '파일 크기 줄이기', 'Bestand verkleinen', 'Zmniejsz rozmiar pliku', 'Уменьшить размер файла'],
  ['Make a PDF smaller', 'Haz que un PDF ocupe menos', 'Rendre un PDF plus léger', 'Ein PDF verkleinern', 'Rendi più piccolo un PDF', 'Deixe um PDF menor', 'PDF を小さくする', '压缩 PDF', 'PDF 크기 줄이기', 'Een PDF kleiner maken', 'Zmniejsz plik PDF', 'Сделать PDF меньше'],
  ['Redact', 'Censurar', 'Biffer', 'Schwärzen', 'Oscura', 'Redigir', '墨消し', '涂黑', '교정', 'Onleesbaar maken', 'Zredaguj', 'Скрыть данные'],
  ['Remove sensitive content for good', 'Elimina contenido sensible para siempre', 'Supprimer définitivement le contenu sensible', 'Sensible Inhalte endgültig entfernen', 'Rimuovi definitivamente i contenuti sensibili', 'Remova conteúdo sigiloso definitivamente', '機密情報を完全に削除', '永久删除敏感内容', '민감한 내용 영구 삭제', 'Gevoelige inhoud definitief verwijderen', 'Trwale usuń poufną treść', 'Навсегда удалить конфиденциальное'],
  ['Make searchable', 'Hacer que se pueda buscar', 'Rendre consultable', 'Durchsuchbar machen', 'Rendi ricercabile', 'Tornar pesquisável', '検索可能にする', '使其可搜索', '검색 가능하게 만들기', 'Doorzoekbaar maken', 'Umożliw wyszukiwanie', 'Сделать доступным для поиска'],
  ['Recognize text in scans', 'Reconoce el texto de los escaneos', 'Reconnaître le texte des numérisations', 'Text in Scans erkennen', 'Riconosci il testo nelle scansioni', 'Reconheça o texto em digitalizações', 'スキャンの文字を認識', '识别扫描件中的文字', '스캔의 텍스트 인식', 'Tekst in scans herkennen', 'Rozpoznaj tekst w skanach', 'Распознать текст в сканах'],
  ['See what changed between versions', 'Mira qué cambió entre versiones', 'Voir ce qui a changé entre les versions', 'Änderungen zwischen Versionen sehen', 'Vedi cosa è cambiato tra le versioni', 'Veja o que mudou entre as versões', 'バージョン間の変更を確認', '查看版本之间的变化', '버전 간 변경 내용 보기', 'Zien wat er tussen versies is gewijzigd', 'Zobacz zmiany między wersjami', 'Увидеть изменения между версиями'],
  // Dialogs and preferences
  ['Cancel', 'Cancelar', 'Annuler', 'Abbrechen', 'Annulla', 'Cancelar', 'キャンセル', '取消', '취소', 'Annuleren', 'Anuluj', 'Отмена'],
  ['Done', 'Listo', 'Terminé', 'Fertig', 'Fine', 'Concluído', '完了', '完成', '완료', 'Gereed', 'Gotowe', 'Готово'],
  ['OK', 'Aceptar', 'OK', 'OK', 'OK', 'OK', 'OK', '确定', '확인', 'OK', 'OK', 'ОК'],
  ['Password needed', 'Se necesita una contraseña', 'Mot de passe requis', 'Kennwort erforderlich', 'Password necessaria', 'Senha necessária', 'パスワードが必要です', '需要密码', '암호 필요', 'Wachtwoord nodig', 'Wymagane hasło', 'Нужен пароль'],
  ['Password', 'Contraseña', 'Mot de passe', 'Kennwort', 'Password', 'Senha', 'パスワード', '密码', '암호', 'Wachtwoord', 'Hasło', 'Пароль'],
  ['That password was not right.', 'Esa contraseña no es correcta.', 'Ce mot de passe est incorrect.', 'Dieses Kennwort ist falsch.', 'La password non è corretta.', 'Essa senha não está correta.', 'パスワードが違います。', '密码不正确。', '암호가 올바르지 않습니다.', 'Dat wachtwoord klopt niet.', 'To hasło jest nieprawidłowe.', 'Неверный пароль.'],
  ['Nothing matches that.', 'No hay coincidencias.', 'Aucun résultat.', 'Keine Treffer.', 'Nessun risultato.', 'Nada corresponde a isso.', '一致するものはありません。', '没有匹配项。', '일치하는 항목이 없습니다.', 'Niets komt daarmee overeen.', 'Brak dopasowań.', 'Совпадений нет.'],
  ['This page has no text.', 'Esta página no tiene texto.', 'Cette page ne contient pas de texte.', 'Diese Seite enthält keinen Text.', 'Questa pagina non contiene testo.', 'Esta página não tem texto.', 'このページにテキストはありません。', '此页没有文字。', '이 페이지에는 텍스트가 없습니다.', 'Deze pagina bevat geen tekst.', 'Ta strona nie zawiera tekstu.', 'На этой странице нет текста.'],
  ['Appearance', 'Apariencia', 'Apparence', 'Darstellung', 'Aspetto', 'Aparência', '外観', '外观', '모양', 'Weergave', 'Wygląd', 'Оформление'],
  ['Match the system', 'Igual que el sistema', 'Comme le système', 'Wie das System', 'Come il sistema', 'Igual ao sistema', 'システムに合わせる', '跟随系统', '시스템과 동일', 'Systeem volgen', 'Jak w systemie', 'Как в системе'],
  ['Light', 'Claro', 'Clair', 'Hell', 'Chiaro', 'Claro', 'ライト', '浅色', '밝게', 'Licht', 'Jasny', 'Светлая'],
  ['Dark', 'Oscuro', 'Sombre', 'Dunkel', 'Scuro', 'Escuro', 'ダーク', '深色', '어둡게', 'Donker', 'Ciemny', 'Тёмная'],
  ['Page colors', 'Colores de página', 'Couleurs de page', 'Seitenfarben', 'Colori pagina', 'Cores da página', 'ページの色', '页面颜色', '페이지 색', 'Paginakleuren', 'Kolory strony', 'Цвета страницы'],
  ['As the document has them', 'Los del documento', 'Celles du document', 'Wie im Dokument', 'Come nel documento', 'As do documento', '文書のまま', '与文档相同', '문서 그대로', 'Zoals in het document', 'Jak w dokumencie', 'Как в документе'],
  ['High contrast', 'Alto contraste', 'Contraste élevé', 'Hoher Kontrast', 'Contrasto elevato', 'Alto contraste', 'ハイコントラスト', '高对比度', '고대비', 'Hoog contrast', 'Wysoki kontrast', 'Высокий контраст'],
  ['Sepia', 'Sepia', 'Sépia', 'Sepia', 'Seppia', 'Sépia', 'セピア', '棕褐色', '세피아', 'Sepia', 'Sepia', 'Сепия'],
  ['Opening zoom', 'Zoom al abrir', 'Zoom à l\'ouverture', 'Zoom beim Öffnen', 'Zoom di apertura', 'Zoom ao abrir', '開くときの倍率', '打开时的缩放', '열 때 배율', 'Zoom bij openen', 'Powiększenie przy otwarciu', 'Масштаб при открытии'],
  ['Your name, for comments and signatures', 'Tu nombre, para comentarios y firmas', 'Votre nom, pour les commentaires et signatures', 'Ihr Name für Kommentare und Signaturen', 'Il tuo nome, per commenti e firme', 'Seu nome, para comentários e assinaturas', 'コメントと署名に使う名前', '用于注释和签名的姓名', '주석과 서명에 쓸 이름', 'Uw naam, voor opmerkingen en handtekeningen', 'Twoje nazwisko do komentarzy i podpisów', 'Ваше имя для комментариев и подписей'],
  ['Run form scripts, in a sandbox', 'Ejecutar scripts de formularios, en un entorno aislado', 'Exécuter les scripts de formulaire, dans un bac à sable', 'Formularskripte in einer Sandbox ausführen', 'Esegui gli script dei moduli, in una sandbox', 'Executar scripts de formulário, em uma área isolada', 'フォームのスクリプトをサンドボックスで実行', '在沙盒中运行表单脚本', '샌드박스에서 양식 스크립트 실행', 'Formulierscripts uitvoeren in een sandbox', 'Uruchamiaj skrypty formularzy w piaskownicy', 'Запускать скрипты форм в песочнице'],
  ['Trusted certificates', 'Certificados de confianza', 'Certificats de confiance', 'Vertrauenswürdige Zertifikate', 'Certificati attendibili', 'Certificados confiáveis', '信頼済み証明書', '受信任的证书', '신뢰할 수 있는 인증서', 'Vertrouwde certificaten', 'Zaufane certyfikaty', 'Доверенные сертификаты'],
  ['Add certificates', 'Añadir certificados', 'Ajouter des certificats', 'Zertifikate hinzufügen', 'Aggiungi certificati', 'Adicionar certificados', '証明書を追加', '添加证书', '인증서 추가', 'Certificaten toevoegen', 'Dodaj certyfikaty', 'Добавить сертификаты'],
  ['Remove all', 'Quitar todos', 'Tout supprimer', 'Alle entfernen', 'Rimuovi tutti', 'Remover todos', 'すべて削除', '全部移除', '모두 제거', 'Alles verwijderen', 'Usuń wszystko', 'Удалить все'],
  ['Updates', 'Actualizaciones', 'Mises à jour', 'Updates', 'Aggiornamenti', 'Atualizações', '更新', '更新', '업데이트', 'Updates', 'Aktualizacje', 'Обновления'],
  ['Language', 'Idioma', 'Langue', 'Sprache', 'Lingua', 'Idioma', '言語', '语言', '언어', 'Taal', 'Język', 'Язык'],
  // The tool panel
  ['Filter', 'Filtrar', 'Filtrer', 'Filtern', 'Filtra', 'Filtrar', 'フィルター', '筛选', '필터', 'Filteren', 'Filtruj', 'Фильтр'],
  ['Run', 'Ejecutar', 'Exécuter', 'Ausführen', 'Esegui', 'Executar', '実行', '运行', '실행', 'Uitvoeren', 'Uruchom', 'Выполнить'],
  ['Back to the list', 'Volver a la lista', 'Retour à la liste', 'Zurück zur Liste', 'Torna all\'elenco', 'Voltar à lista', '一覧に戻る', '返回列表', '목록으로 돌아가기', 'Terug naar de lijst', 'Wróć do listy', 'Назад к списку'],
  ['Open a document to use this.', 'Abre un documento para usar esto.', 'Ouvrez un document pour utiliser ceci.', 'Öffnen Sie ein Dokument, um dies zu verwenden.', 'Apri un documento per usare questa funzione.', 'Abra um documento para usar isto.', 'これを使うには文書を開いてください。', '请打开文档以使用此功能。', '이 기능을 사용하려면 문서를 여세요.', 'Open een document om dit te gebruiken.', 'Otwórz dokument, aby tego użyć.', 'Откройте документ, чтобы использовать это.'],
  ['Actions', 'Acciones', 'Actions', 'Aktionen', 'Azioni', 'Ações', 'アクション', '操作', '작업', 'Acties', 'Działania', 'Действия'],
  ['New', 'Nuevo', 'Nouveau', 'Neu', 'Nuovo', 'Novo', '新規', '新建', '새로 만들기', 'Nieuw', 'Nowy', 'Создать'],
  ['Import', 'Importar', 'Importer', 'Importieren', 'Importa', 'Importar', '読み込み', '导入', '가져오기', 'Importeren', 'Importuj', 'Импорт'],
  ['Export', 'Exportar', 'Exporter', 'Exportieren', 'Esporta', 'Exportar', '書き出し', '导出', '내보내기', 'Exporteren', 'Eksportuj', 'Экспорт'],
  ['Delete', 'Eliminar', 'Supprimer', 'Löschen', 'Elimina', 'Excluir', '削除', '删除', '삭제', 'Verwijderen', 'Usuń', 'Удалить'],
  ['Cloud storage', 'Almacenamiento en la nube', 'Stockage dans le cloud', 'Cloud-Speicher', 'Archiviazione cloud', 'Armazenamento em nuvem', 'クラウドストレージ', '云存储', '클라우드 저장소', 'Cloudopslag', 'Magazyn w chmurze', 'Облачное хранилище'],
  // Newer words
  ['A policy holds settings, and passwords are given each time.', 'Una directiva guarda la configuración; las contraseñas se indican cada vez.', 'Une stratégie contient les réglages ; les mots de passe sont saisis à chaque fois.', 'Eine Richtlinie enthält Einstellungen, Kennwörter werden jedes Mal angegeben.', 'Un criterio contiene le impostazioni; le password si inseriscono ogni volta.', 'Uma política guarda as configurações; as senhas são informadas a cada vez.', 'ポリシーには設定のみを保存し、パスワードは毎回入力します。', '策略只保存设置，密码每次输入。', '정책에는 설정만 저장되며 암호는 매번 입력합니다.', 'Een beleid bevat instellingen; wachtwoorden geeft u elke keer op.', 'Zasada przechowuje ustawienia, a hasła podaje się za każdym razem.', 'Политика хранит настройки, а пароли вводятся каждый раз.'],
  ['Allow changes', 'Permitir cambios', 'Autoriser les modifications', 'Änderungen zulassen', 'Consenti modifiche', 'Permitir alterações', '変更を許可', '允许更改', '변경 허용', 'Wijzigingen toestaan', 'Zezwalaj na zmiany', 'Разрешить изменения'],
  ['Allow comments', 'Permitir comentarios', 'Autoriser les commentaires', 'Kommentare zulassen', 'Consenti commenti', 'Permitir comentários', '注釈を許可', '允许注释', '주석 허용', 'Opmerkingen toestaan', 'Zezwalaj na komentarze', 'Разрешить комментарии'],
  ['Allow copying', 'Permitir copiar', 'Autoriser la copie', 'Kopieren zulassen', 'Consenti copia', 'Permitir cópia', 'コピーを許可', '允许复制', '복사 허용', 'Kopiëren toestaan', 'Zezwalaj na kopiowanie', 'Разрешить копирование'],
  ['Allowed', 'Permitido', 'Autorisé', 'Erlaubt', 'Consentito', 'Permitido', '許可', '允许', '허용', 'Toegestaan', 'Dozwolone', 'Разрешено'],
  ['Article', 'Artículo', 'Article', 'Artikel', 'Articolo', 'Artigo', '記事', '文章', '기사', 'Artikel', 'Artykuł', 'Статья'],
  ['Articles', 'Artículos', 'Articles', 'Artikel', 'Articoli', 'Artigos', '記事', '文章', '기사', 'Artikelen', 'Artykuły', 'Статьи'],
  ['Attached files', 'Archivos adjuntos', 'Fichiers joints', 'Angehängte Dateien', 'File allegati', 'Arquivos anexados', '添付ファイル', '附件', '첨부 파일', 'Bijgevoegde bestanden', 'Załączone pliki', 'Вложенные файлы'],
  ['Drag to zoom', 'Arrastrar para ampliar', 'Faire glisser pour zoomer', 'Zum Zoomen ziehen', 'Trascina per ingrandire', 'Arrastar para aplicar zoom', 'ドラッグでズーム', '拖动以缩放', '끌어서 확대/축소', 'Slepen om te zoomen', 'Przeciągnij, aby powiększyć', 'Масштаб перетаскиванием'],
  ['In this portfolio', 'En esta cartera', 'Dans ce portfolio', 'In diesem Portfolio', 'In questo portfolio', 'Neste portfólio', 'このポートフォリオ内', '此文件包中', '이 포트폴리오에서', 'In deze portfolio', 'W tym portfolio', 'В этом портфолио'],
  ['Loupe', 'Lupa', 'Loupe', 'Lupe', 'Lente', 'Lupa', 'ルーペ', '放大镜', '돋보기', 'Vergrootglas', 'Lupa', 'Лупа'],
  ['Low quality only', 'Solo baja calidad', 'Basse qualité uniquement', 'Nur niedrige Qualität', 'Solo bassa qualità', 'Somente baixa qualidade', '低品質のみ', '仅低质量', '저품질만', 'Alleen lage kwaliteit', 'Tylko niska jakość', 'Только низкое качество'],
  ['Map', 'Mapa', 'Carte', 'Karte', 'Mappa', 'Mapa', '地図', '地图', '지도', 'Kaart', 'Mapa', 'Карта'],
  ['Move the pointer over the map.', 'Mueva el puntero sobre el mapa.', 'Déplacez le pointeur sur la carte.', 'Bewegen Sie den Zeiger über die Karte.', 'Sposta il puntatore sulla mappa.', 'Mova o ponteiro sobre o mapa.', 'ポインターを地図の上に移動してください。', '将指针移到地图上。', '포인터를 지도 위로 옮기세요.', 'Beweeg de aanwijzer over de kaart.', 'Przesuń wskaźnik nad mapę.', 'Наведите указатель на карту.'],
  ['Name', 'Nombre', 'Nom', 'Name', 'Nome', 'Nome', '名前', '名称', '이름', 'Naam', 'Nazwa', 'Название'],
  ['Name for this tool set', 'Nombre de este conjunto', 'Nom de cet ensemble', 'Name für diesen Werkzeugsatz', 'Nome di questo set', 'Nome deste conjunto', 'このツールセットの名前', '此工具集的名称', '이 도구 세트의 이름', 'Naam voor deze gereedschapsset', 'Nazwa tego zestawu', 'Название этого набора'],
  ['New policy', 'Nueva directiva', 'Nouvelle stratégie', 'Neue Richtlinie', 'Nuovo criterio', 'Nova política', '新しいポリシー', '新建策略', '새 정책', 'Nieuw beleid', 'Nowa zasada', 'Новая политика'],
  ['New window', 'Ventana nueva', 'Nouvelle fenêtre', 'Neues Fenster', 'Nuova finestra', 'Nova janela', '新しいウィンドウ', '新建窗口', '새 창', 'Nieuw venster', 'Nowe okno', 'Новое окно'],
  ['Next box', 'Cuadro siguiente', 'Zone suivante', 'Nächster Rahmen', 'Riquadro successivo', 'Próxima caixa', '次のボックス', '下一框', '다음 상자', 'Volgend vak', 'Następne pole', 'Следующий блок'],
  ['Not allowed', 'No permitido', 'Non autorisé', 'Nicht erlaubt', 'Non consentito', 'Não permitido', '許可しない', '不允许', '허용 안 함', 'Niet toegestaan', 'Niedozwolone', 'Запрещено'],
  ['Page', 'Página', 'Page', 'Seite', 'Pagina', 'Página', 'ページ', '页', '페이지', 'Pagina', 'Strona', 'Страница'],
  ['Pan and zoom window', 'Ventana de desplazamiento y zoom', 'Fenêtre de panoramique et zoom', 'Schwenken und Zoomen', 'Finestra panoramica e zoom', 'Janela de panorâmica e zoom', 'パンとズームのウィンドウ', '平移和缩放窗口', '이동 및 확대/축소 창', 'Venster voor pannen en zoomen', 'Okno przesuwania i powiększania', 'Окно панорамирования и масштаба'],
  ['Password to change permissions', 'Contraseña para cambiar permisos', 'Mot de passe pour modifier les droits', 'Kennwort zum Ändern der Berechtigungen', 'Password per modificare le autorizzazioni', 'Senha para alterar permissões', '権限を変更するパスワード', '更改权限的密码', '권한 변경 암호', 'Wachtwoord om machtigingen te wijzigen', 'Hasło do zmiany uprawnień', 'Пароль для изменения разрешений'],
  ['Password to open', 'Contraseña para abrir', 'Mot de passe d’ouverture', 'Kennwort zum Öffnen', 'Password di apertura', 'Senha para abrir', '開くためのパスワード', '打开密码', '열기 암호', 'Wachtwoord om te openen', 'Hasło otwarcia', 'Пароль для открытия'],
  ['Previous box', 'Cuadro anterior', 'Zone précédente', 'Vorheriger Rahmen', 'Riquadro precedente', 'Caixa anterior', '前のボックス', '上一框', '이전 상자', 'Vorig vak', 'Poprzednie pole', 'Предыдущий блок'],
  ['Printing', 'Impresión', 'Impression', 'Drucken', 'Stampa', 'Impressão', '印刷', '打印', '인쇄', 'Afdrukken', 'Drukowanie', 'Печать'],
  ['Record a comment', 'Grabar un comentario', 'Enregistrer un commentaire', 'Kommentar aufnehmen', 'Registra un commento', 'Gravar um comentário', 'コメントを録音', '录制注释', '주석 녹음', 'Opmerking opnemen', 'Nagraj komentarz', 'Записать комментарий'],
  ['Security policies', 'Directivas de seguridad', 'Stratégies de sécurité', 'Sicherheitsrichtlinien', 'Criteri di sicurezza', 'Políticas de segurança', 'セキュリティポリシー', '安全策略', '보안 정책', 'Beveiligingsbeleid', 'Zasady zabezpieczeń', 'Политики безопасности'],
  ['Show the location under the pointer', 'Mostrar la ubicación bajo el puntero', 'Afficher la position sous le pointeur', 'Position unter dem Zeiger anzeigen', 'Mostra la posizione sotto il puntatore', 'Mostrar o local sob o ponteiro', 'ポインターの位置を表示', '显示指针下的位置', '포인터 아래 위치 표시', 'Locatie onder de aanwijzer tonen', 'Pokaż położenie pod wskaźnikiem', 'Показать место под указателем'],
  ['Spoken comments', 'Comentarios hablados', 'Commentaires vocaux', 'Gesprochene Kommentare', 'Commenti vocali', 'Comentários falados', '音声コメント', '语音注释', '음성 주석', 'Gesproken opmerkingen', 'Komentarze głosowe', 'Голосовые комментарии'],
  ['Stop recording', 'Detener la grabación', 'Arrêter l’enregistrement', 'Aufnahme beenden', 'Interrompi registrazione', 'Parar gravação', '録音を停止', '停止录制', '녹음 중지', 'Opname stoppen', 'Zatrzymaj nagrywanie', 'Остановить запись'],
  ['This box has no text.', 'Este cuadro no tiene texto.', 'Cette zone ne contient pas de texte.', 'Dieser Rahmen enthält keinen Text.', 'Questo riquadro non contiene testo.', 'Esta caixa não tem texto.', 'このボックスにはテキストがありません。', '此框没有文本。', '이 상자에는 텍스트가 없습니다.', 'Dit vak bevat geen tekst.', 'To pole nie zawiera tekstu.', 'В этом блоке нет текста.'],
  ['Tool sets', 'Conjuntos de herramientas', 'Ensembles d’outils', 'Werkzeugsätze', 'Set di strumenti', 'Conjuntos de ferramentas', 'ツールセット', '工具集', '도구 세트', 'Gereedschapssets', 'Zestawy narzędzi', 'Наборы инструментов'],
  ['from your organization', 'de su organización', 'de votre organisation', 'von Ihrer Organisation', 'dalla tua organizzazione', 'da sua organização', '組織から', '来自您的组织', '조직에서 제공', 'van uw organisatie', 'z Twojej organizacji', 'от вашей организации'],
];

const CATALOGS = new Map<string, Map<string, string>>(ORDER.map((code, i) => [code, new Map(TABLE.map((row) => [row[0], row[i + 1]]))]));

/** The words of the languages kept apart from the table, which come in the table's order. */
const wordsOf = (words: string): string[] => words.split(/\n?\|/).map((w) => w.trim());
for (const { code, words } of MORE_LANGUAGES) {
  const list = wordsOf(words);
  CATALOGS.set(code, new Map(TABLE.map((row, i) => [row[0], list[i]])));
}

let current: Map<string, string> | undefined;

/** The language to show: the one chosen, or the system's if Folio has it. */
export function pickLanguage(chosen: string, system: string): string {
  if (chosen && (chosen === 'en' || CATALOGS.has(chosen))) return chosen;
  // The whole name first, since Taiwan's Chinese is not the Chinese the short name means.
  const parts = system.split('-');
  const whole = parts[0].toLowerCase() === 'zh' && /^(tw|hk|mo|hant)$/i.test(parts[1] ?? '') ? 'zh-TW' : system;
  if (CATALOGS.has(whole)) return whole;
  // Norwegian goes by several names, and Hebrew by an older one too.
  const first = parts[0].toLowerCase();
  const short = first === 'no' || first === 'nn' ? 'nb' : first === 'iw' ? 'he' : first;
  return CATALOGS.has(short) ? short : 'en';
}

/** Languages written from right to left, for which the interface mirrors. */
export const RIGHT_TO_LEFT = new Set(['ar', 'he']);

export function setLanguage(code: string): void {
  current = CATALOGS.get(code);
  document.documentElement.lang = code;
  document.documentElement.dir = RIGHT_TO_LEFT.has(code) ? 'rtl' : 'ltr';
}

/** The app's words in the chosen language, or as they are if there is no translation yet. */
export const t = (text: string): string => current?.get(text) ?? text;

/** For checking the table. */
export const translationTable = (): Array<[string, ...string[]]> => TABLE;
export const translationOrder = ORDER;
export const moreTranslations = (): Array<{ code: string; words: string[] }> => MORE_LANGUAGES.map(({ code, words }) => ({ code, words: wordsOf(words) }));
