import { CommonModule } from '@angular/common';
import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  EventEmitter,
  forwardRef,
  inject,
  Input,
  OnDestroy,
  OnInit,
  Output,
  ViewChild
} from '@angular/core';
import { ControlValueAccessor, FormsModule, NG_VALUE_ACCESSOR } from '@angular/forms';
import { Observable, Subscription, fromEvent, fromEventPattern } from 'rxjs';
import { filter } from 'rxjs/operators';
import { PlatformService } from './core/platform.service';
import { AiDocumentConflictError, AiDocumentRange, AiDocumentSession, AiDocumentSessionOptions } from './ai/ai-document';
import { AiDocumentSessionHost, AiDocumentSessionImpl, AiHistoryCheckpoint } from './ai/ai-document-session';
import { DiagramBuilderComponent } from './diagram-builder/diagram-builder.component';
import { FormulaBuilderComponent } from './formula-builder/formula-builder.component';
import { ImageUploadComponent } from './image-upload/image-upload.component';
import { LinkUploadComponent } from './link-upload/link-upload.component';
import { MainModalService } from './main-modal/main-modal.service';
import { NgMarkedPreviewComponent } from './preview/ng-marked-preview.component';
import { EditorOptService } from './services/editor-opt.service';
import { EditorShortcutService } from './services/editor-shortcut.service';
import { EditorStateManageService } from './services/editor-state-manage.service';
import { EditorStorageService } from './services/editor-storage.service';
import { NgMarkedEditorService } from './services/ng-marked-editor.service';
import { ToolBarComponent } from './tool-bar/tool-bar.component';
import { EditorShortcutAction, isDarkTheme, MdSelection, NgMarkedEditorOption, ThemeType, VisualInsertPayload } from './types/editor';
import { TextareaSelectionService } from './utils/textarea-selection.service';

@Component({
  selector: 'ng-marked-editor',
  standalone: true,
  imports: [CommonModule, FormsModule, ToolBarComponent, NgMarkedPreviewComponent],
  templateUrl: './ng-marked-editor.html',
  styleUrls: ['./styles/ng-marked-editor.component.less'],
  providers: [
    EditorOptService,
    EditorShortcutService,
    EditorStateManageService,
    EditorStorageService,
    MainModalService,
    NgMarkedEditorService,
    {
      provide: NG_VALUE_ACCESSOR,
      useExisting: forwardRef(() => NgMarkedEditorComponent),
      multi: true
    }
  ],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class NgMarkedEditorComponent implements OnInit, OnDestroy, ControlValueAccessor, AiDocumentSessionHost {
  private readonly platform = inject(PlatformService);
  private readonly ngMarkedEditorService = inject(NgMarkedEditorService);
  private readonly textareaSelectionService = inject(TextareaSelectionService);
  private readonly editorOptService = inject(EditorOptService);
  private readonly cdk = inject(ChangeDetectorRef);
  private readonly editorStateManageService = inject(EditorStateManageService);
  private readonly mainModalService = inject(MainModalService);
  private readonly editorStorageService = inject(EditorStorageService);
  private readonly shortcutService = inject(EditorShortcutService);

  optionValue?: NgMarkedEditorOption;

  @Input()
  set option(option: NgMarkedEditorOption) {
    this.optionValue = Object.assign({}, this.ngMarkedEditorService.getDefaultOption(), option);
    this.ngMarkedEditorService.setOption(this.optionValue);
    this.syncAutoSave();
    // 文本域已存在时按新配置重新绑定快捷键
    if (this.textareaElement) {
      this.subscribeShortcuts();
    }
  }

  get option(): NgMarkedEditorOption {
    return this.optionValue || this.ngMarkedEditorService.getDefaultOption();
  }

  // 点击保存时向外面抛出事件
  @Output()
  saveChange = new EventEmitter<string>();

  // 自定义上传回调
  @Input()
  fileUploadChange?: (file: File) => any;

  // 主题
  @Input()
  theme: ThemeType = 'default';

  // 只读模式：内容不可编辑，工具栏编辑类按钮禁用，预览 / 源码 / 全屏仍可用
  @Input()
  readonly = false;

  get isDark(): boolean {
    return isDarkTheme(this.theme);
  }

  private appKey = '';
  // 服务实例传递给子组件使用
  editorStateManageInstance?: EditorStateManageService;
  ngMarkedEditorRefValue?: ElementRef<HTMLElement>;
  textareaRefValue?: ElementRef<HTMLTextAreaElement>;

  rootValue = '';
  /** AI 流式期间降低 Markdown 全量渲染频率，事务终结后立即恢复 */
  aiPreviewActive = false;

  editorState = {
    zoom: false,
    full: false,
    preview: true,
    code: false
  };

  domText = '';

  // 表单属性
  disabled = false;

  scrollH = 0;
  isjsScroll = false; // 判断非用户行为滚动
  jsScrollTime?: ReturnType<typeof setTimeout>;
  tempTIme?: ReturnType<typeof setTimeout>;

  private readonly subscriptions: Subscription[] = [];
  // 快捷键与历史记录监听
  private shortcutSubs: Subscription[] = [];
  private pendingVisualSelection?: MdSelection;
  /** 当前未结束的 AI 文档会话，同一编辑器同时只允许一个 */
  private activeAiSession?: AiDocumentSessionImpl;
  /** 组件是否已销毁，避免销毁后的异步回调触发变更检测 */
  private destroyed = false;

  @ViewChild('ngMarkedEditorTpl')
  set ngMarkedEditorRef(elm: ElementRef<HTMLElement>) {
    if (elm) {
      this.ngMarkedEditorRefValue = elm;
      this.editorOptService.setElm(elm);
    }
  }

  @ViewChild('textareaTpl')
  set textareaRef(e: ElementRef<HTMLTextAreaElement> | undefined) {
    this.textareaRefValue = e;
    if (e && this.platform.isBrowser) {
      this.subscribeShortcuts();
      this.initTextareaEvent();
    }
  }

  get textareaRef(): ElementRef<HTMLTextAreaElement> | undefined {
    return this.textareaRefValue;
  }

  get hasHistory(): boolean {
    return this.editorStateManageService.hasPre();
  }

  private get textareaElement(): HTMLTextAreaElement | undefined {
    return this.textareaRef?.nativeElement;
  }

  constructor() {
    this.editorState = this.editorOptService.state;
    this.editorStateManageInstance = this.editorStateManageService;
  }

  ngOnInit(): void {
    // option setter 已合并宿主配置；仅在未传入 option 时补默认值，避免覆盖 autoSave 等输入。
    if (!this.optionValue) {
      this.option = this.ngMarkedEditorService.getDefaultOption();
    }
    this.subscribeModalEvent();
    this.createAppKey();
  }

  getAppkey(): string {
    return this.appKey;
  }

  setAppKey(appkey: string): void {
    this.appKey = appkey;
  }

  @Input()
  set value(value: string) {
    this.rootValue = value;
    this.editorStorageService.saveEvent.emit(value);
  }

  get value(): string {
    return this.rootValue;
  }

  // textarea 输入时同步 value 与表单绑定（撤销栈由 keydown 维护）
  onTextChange(value: string): void {
    this.rootValue = value;
    this.editorStorageService.saveEvent.emit(value);
    this.propsChange(value);
  }

  // 点击工具条按钮时的响应方法
  toolbarClick($event: any): void {
    const { name, item, value } = $event;
    const { type, salis } = item;

    const dealFunction = (e: string, index: number): string =>
      index === 0 ? e : e.substring(0, 1).toUpperCase() + e.substring(1);

    if (type === 'editor-state') { // 一般控制编辑器的展示
      const fnName = name.split('-').map(dealFunction).join('');
      const fn = (this.editorOptService as any)[fnName];
      if (typeof fn === 'function') {
        this.editorState = fn.call(this.editorOptService);
      }
    } else if (type === 'editor-opt') { // 控制浏览器的固有操作
      const fnName = name.split('-').map(dealFunction).join('');
      const fn = (this.editorOptService as any)[fnName];
      if (typeof fn === 'function') {
        fn.call(this.editorOptService);
      }
    } else if (type === 'editor-transform') { // 对文本进行转换的
      const fnName = name.split('-').map(dealFunction).join('');
      const fn = (this.editorOptService as any)[fnName];
      if (typeof fn === 'function') {
        const result = fn.call(this.editorOptService, this.value);
        if (result instanceof Promise) {
          result.then((res: string) => {
            this.applyTransformValue(res);
          });
        } else {
          this.applyTransformValue(result);
        }
      }
    } else if (type === 'insert') { // 能够直接插入的
      if (value === 'visual' && (name === 'gongshi' || name === 'liuchengtu')) {
        this.openVisualBuilder(name === 'gongshi' ? 'formula' : 'diagram');
        return;
      }
      const section = this.textareaSelectionService.getSelection(this.textareaElement);
      if (this.editorOptService[name as 'bold']) {
        const res = this.editorOptService[name as 'bold' | 'title'](this.value, section, value);
        this.insertValue(res);
      } else if (this.editorOptService[salis as 'bold']) {
        const res = this.editorOptService[salis as 'bold'](this.value, section);
        this.insertValue(res);
      }
    } else if (type === 'modal') { // 如果是弹出框
      if (name === 'image') {
        this.mainModalService.create({
          content: ImageUploadComponent,
          modalParams: {
            theme: this.theme,
            ngMarkedEditorService: this.ngMarkedEditorService
          }
        });
      } else if (name === 'link') {
        this.openLinkModal();
      }
    } else if (name === 'baocun') {
      this.editorStorageService.saveImidet(this.value);
      this.saveChange.emit(this.value);
    } else if (name === 'revoke') {
      this.undo();
    } else if (name === 'next') {
      this.redo();
    }
    this.cdk.markForCheck();
  }

  private applyTransformValue(value: string): void {
    this.setValueSilently(value || '');
    this.editorStateManageService.pushState({ value: this.value });
    this.cdk.markForCheck();
  }

  private insertValue(res: { value: string; selectStart: number; selectEnd: number }): void {
    this.setValueSilently(res.value);
    this.editorStateManageService.pushState({ value: this.value });
    this.editorStateManageService.toolEvent.emit(true);
    setTimeout(() => {
      this.textareaSelectionService.textSelect(this.textareaElement, res.selectStart, res.selectEnd);
    }, 1);
  }

  // 撤销/回滚等内部更新，不回写表单
  private setValueSilently(value: string): void {
    this.rootValue = value;
    this.editorStorageService.saveEvent.emit(value);
  }

  // ===== AI 文档会话适配 =====

  /** 当前是否允许 AI 修改文档 */
  isEditable(): boolean {
    return !this.readonly && !this.disabled;
  }

  /** 返回当前全文，供 AI 会话做冲突检测 */
  getValue(): string {
    return this.rootValue;
  }

  /** 返回 textarea 当前选区；服务端或未渲染时回退到文档末尾 */
  getSelectionRange(): AiDocumentRange {
    const textarea = this.textareaElement;
    if (!textarea) {
      return { start: this.rootValue.length, end: this.rootValue.length };
    }
    return {
      start: textarea.selectionStart ?? this.rootValue.length,
      end: textarea.selectionEnd ?? textarea.selectionStart ?? this.rootValue.length
    };
  }

  /**
   * 创建一次 AI 文档事务。
   * 同一编辑器已有活动会话时拒绝创建，避免多个流互相覆盖。
   */
  createAiSession(options: AiDocumentSessionOptions = {}): AiDocumentSession {
    if (this.activeAiSession?.active) {
      throw new Error('已有进行中的 AI 生成会话，请先接受或拒绝');
    }
    const session = new AiDocumentSessionImpl(this, options);
    this.activeAiSession = session;
    this.aiPreviewActive = true;
    this.cdk.markForCheck();
    return session;
  }

  /**
   * 流式预览写入：同步 Angular 表单、自动保存与预览，但不写撤销栈。
   * @internal 由 AiDocumentSessionImpl 调用
   */
  applyPreviewValue(value: string): void {
    if (this.rootValue === value) {
      return;
    }
    this.rootValue = value;
    if (!this.destroyed) {
      this.editorStorageService.saveEvent.emit(value);
      this.cdk.markForCheck();
    }
    // 即使视图正在销毁，也要让仍存活的 FormControl 收到还原后的最终值。
    this.propsChange(value);
  }

  setAiPreviewActive(active: boolean): void {
    this.aiPreviewActive = active;
    this.cdk.markForCheck();
  }

  /**
   * 会话开始时确保基线在历史栈顶。
   * 若栈顶不是当前值（例如刚撤销过），临时压入基线，拒绝时可精确移除。
   * @internal
   */
  prepareBaseHistory(baseValue: string): AiHistoryCheckpoint | null {
    const history = this.editorStateManageService;
    const top = history.stateStacks[history.stateStacks.length - 1];
    if (top?.value === baseValue) {
      return {
        pushed: false,
        index: history.stateStacks.length - 1,
        redoStack: history.yStacks.map((state) => ({ ...state }))
      };
    }
    // pushState 会按 editorState.value 去重；栈空但 editorState 已是基线时先重置，
    // 确保临时基线真实入栈，拒绝时才能精确移除。
    if (history.editorState.value === baseValue) {
      history.editorState = {};
    }
    history.pushState({ value: baseValue });
    return {
      pushed: true,
      index: history.stateStacks.length - 1,
      redoStack: history.yStacks.map((state) => ({ ...state }))
    };
  }

  /**
   * 接受生成结果：只新增一条最终历史，并清空重做栈。
   * @internal
   */
  commitHistory(finalValue: string, push = true): void {
    const history = this.editorStateManageService;
    const checkpoint = this.activeAiSession?.checkpoint;
    if (checkpoint) {
      // 防御非 keydown 路径或事务开始前已存在的 redo 分支：
      // 丢弃检查点之后的所有临时历史，再仅提交一次最终值。
      const end = !push && checkpoint.pushed ? checkpoint.index : checkpoint.index + 1;
      history.stateStacks = history.stateStacks.slice(0, end);
      history.editorState = history.stateStacks[history.stateStacks.length - 1] || {};
    }
    if (push) {
      history.pushState({ value: finalValue });
    }
    // 接受（包括 no-op 接受）形成新的当前分支，必须清空全部 redo。
    history.clearY();
    history.toolEvent.emit(true);
  }

  /**
   * 拒绝生成结果：移除临时基线，且不进入重做栈。
   * @internal
   */
  rollbackBaseHistory(
    checkpoint: AiHistoryCheckpoint | null,
    baseValue: string,
    conflicted = false,
    currentValue?: string
  ): void {
    const history = this.editorStateManageService;
    if (!checkpoint) {
      return;
    }

    if (conflicted) {
      // 临时基线之后可能已有用户在 AI 预览值上的真实输入。
      // 截断整个 AI 分支，并把用户当前值设为新的历史栈顶，避免 redo 复活 AI 临时值。
      history.stateStacks = history.stateStacks.slice(0, checkpoint.index + 1);
      if (checkpoint.pushed) {
        history.stateStacks.splice(checkpoint.index, 1);
      }
      const value = currentValue ?? this.rootValue;
      const top = history.stateStacks[history.stateStacks.length - 1];
      if (top?.value !== value) {
        history.stateStacks.push({ value });
      }
      history.editorState = history.stateStacks[history.stateStacks.length - 1] || { value };
      history.clearY();
      return;
    }

    // 正常拒绝也可能有非 keydown 的等值 CVA 回流或手工压栈；
    // 无论临时基线是否新压入，都截断检查点之后的整个 AI 分支并清空 redo。
    const end = checkpoint.pushed ? checkpoint.index : checkpoint.index + 1;
    history.stateStacks = history.stateStacks.slice(0, end);
    history.editorState = history.stateStacks[history.stateStacks.length - 1] || {};
    // 只丢弃 AI 期间产生的新 redo；会话前已存在的真实重做分支必须保留。
    history.yStacks = checkpoint.redoStack
      ? checkpoint.redoStack.map((state) => ({ ...state }))
      : [];
    history.toolEvent.emit(true);
  }

  /** 恢复 textarea 选区与光标，延迟到 Angular 同步 value 之后执行 */
  restoreSelection(range: AiDocumentRange): void {
    if (this.destroyed) {
      return;
    }
    const start = Math.max(0, Math.min(range.start, this.rootValue.length));
    const end = Math.max(start, Math.min(range.end, this.rootValue.length));
    setTimeout(() => {
      this.textareaSelectionService.textSelect(this.textareaElement, start, end);
    }, 0);
  }

  // 订阅快捷键：textarea 动作 + window 上的 Esc 关闭弹窗
  private subscribeShortcuts(): void {
    this.shortcutSubs.forEach((sub) => sub.unsubscribe());
    this.shortcutSubs = [];
    const textarea = this.textareaElement;
    if (!textarea) {
      return;
    }
    this.shortcutSubs.push(
      this.shortcutService.bind(textarea, this.option?.shortcuts, (action) => this.handleShortcut(action))
    );
    const win = this.platform.window;
    if (win) {
      this.shortcutSubs.push(
        // 仅监听 Esc，不合并默认键位，避免与 textarea 按键重复触发
        this.shortcutService.bind(
          win,
          { closeModal: 'escape' },
          () => {
            if (!this.mainModalService.openModals.length) {
              return false;
            }
            this.mainModalService.closeAll();
            this.pendingVisualSelection = undefined;
            return true;
          },
          { mergeDefaults: false }
        )
      );
    }
    // 历史记录监听需在快捷键之后注册，通过 defaultPrevented 判断事件是否已被处理
    this.subscribeHistoryEvent();
  }

  // 维护撤销栈：处理未被快捷键消费的普通按键
  private subscribeHistoryEvent(): void {
    const textarea = this.textareaElement;
    if (!textarea) {
      return;
    }
    this.shortcutSubs.push(
      fromEvent<KeyboardEvent>(textarea, 'keydown').subscribe((event) => {
        if (event.defaultPrevented || event.isComposing) {
          return;
        }
        if (['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) {
          return;
        }
        // AI 临时值不是用户独立编辑；事务提交/拒绝时会统一整理历史。
        // 此处若继续压栈，方向键等也会让 redo 复活 AI 中间值。
        if (!this.activeAiSession?.active) {
          this.editorStateManageService.pushState({ value: this.value });
        }
        if (this.editorStateManageService.isInputText(event.keyCode)) {
          this.editorStateManageService.clearY();
        }
        this.editorStateManageService.toolEvent.emit(true);
        this.cdk.markForCheck();
      })
    );
  }

  // 处理快捷键动作，返回 false 表示保留浏览器默认行为
  private handleShortcut(action: EditorShortcutAction): boolean {
    // 只读 / 禁用时阻止浏览器默认行为，但不执行编辑动作
    if (this.readonly || this.disabled) {
      return true;
    }
    const section = this.textareaSelectionService.getSelection(this.textareaElement);
    switch (action) {
      case 'bold':
        this.insertValue(this.editorOptService.bold(this.value, section));
        return true;
      case 'italic':
        this.insertValue(this.editorOptService.italic(this.value, section));
        return true;
      case 'underline':
        this.insertValue(this.editorOptService.underline(this.value, section));
        return true;
      case 'strikeThrough':
        this.insertValue(this.editorOptService.through(this.value, section));
        return true;
      case 'inlineCode':
        this.insertValue(this.editorOptService.codeRow(this.value, section));
        return true;
      case 'blockCode':
        this.insertValue(this.editorOptService.code(this.value, section));
        return true;
      case 'insertLink':
        this.openLinkModal();
        return true;
      case 'undo':
        this.undo();
        return true;
      case 'redo':
        this.redo();
        return true;
      case 'save':
        this.editorStorageService.saveImidet(this.value);
        this.saveChange.emit(this.value);
        return true;
      default:
        return false;
    }
  }

  // 撤销
  private undo(): void {
    const state = this.editorStateManageService.rollback();
    if (state) {
      this.setValueSilently(state.value || '');
      // 历史回放不是新输入，不应再次入栈；但必须同步 ngModel、value 输出与预览。
      this.propsChange(state.value || '');
    }
    this.editorStateManageService.toolEvent.emit(true);
    this.cdk.markForCheck();
  }

  // 重做
  private redo(): void {
    const state = this.editorStateManageService.rollInvoke();
    if (state) {
      this.setValueSilently(state.value || '');
      // 历史回放不是新输入，不应再次入栈；但必须同步 ngModel、value 输出与预览。
      this.propsChange(state.value || '');
    }
    this.editorStateManageService.toolEvent.emit(true);
    this.cdk.markForCheck();
  }

  // 打开链接弹窗
  private openLinkModal(): void {
    this.mainModalService.create({
      content: LinkUploadComponent,
      modalParams: {
        theme: this.theme,
        ngMarkedEditorService: this.ngMarkedEditorService
      }
    });
  }

  // 订阅模态框的事件
  private subscribeModalEvent(): void {
    this.subscriptions.push(
      this.ngMarkedEditorService.fileUploadEvent.subscribe((result) => {
        const { type } = result;
        if (type === 'image' || type === 'link') {
          const section = this.textareaSelectionService.getSelection(this.textareaElement);
          const res = this.editorOptService[type as 'image'](this.value, section, result);
          this.setValueSilently(res.value);
          this.textareaSelectionService.textSelect(this.textareaElement, res.selectStart, res.selectEnd);
          this.cdk.markForCheck();
          this.mainModalService.closeAll();
        } else if (type === 'cancel') {
          this.pendingVisualSelection = undefined;
          this.mainModalService.closeAll();
        }
      })
    );

    this.subscriptions.push(
      this.ngMarkedEditorService.beforeUploadEvent.subscribe((file: File) => {
        if (!this.fileUploadChange) {
          throw new Error('is the option of customUpload is true , the fileuploadChange is must be set');
        }
        const res = this.fileUploadChange(file);
        if (res instanceof Promise) {
          res.then((path: string) => {
            this.ngMarkedEditorService.afterUploadEvent.emit(path);
          });
        } else if (res instanceof Observable) {
          res.subscribe((path: string) => {
            this.ngMarkedEditorService.afterUploadEvent.emit(path);
          });
        }
      })
    );

    this.subscriptions.push(
      this.ngMarkedEditorService.visualInsertEvent.subscribe((payload: VisualInsertPayload) => {
        const section = this.pendingVisualSelection ?? this.textareaSelectionService.getSelection(this.textareaElement);
        const res = this.editorOptService.visualInsert(this.value, section, payload);
        this.insertValue(res);
        this.pendingVisualSelection = undefined;
        this.mainModalService.closeAll();
      })
    );
  }

  // 根据最新 option 启动或停止自动保存，支持初始化后动态开关
  private syncAutoSave(): void {
    if (!this.optionValue) {
      return;
    }
    const saveOption = this.optionValue.saveOption;
    if (saveOption.appKey) {
      this.appKey = saveOption.appKey;
    }
    this.editorStorageService.config.timer = saveOption.interval ?? 10000;
    if (saveOption.autoSave) {
      void this.editorStorageService.loadConfig(this.appKey).then(() => {
        if (this.option.saveOption.autoSave && !this.destroyed) {
          this.editorStorageService.start();
        }
      });
    } else {
      this.editorStorageService.stop();
    }
  }

  previewValueChange(event: string): void {
    this.domText = event.replace(/<span class="code-copy">复制代码<\/span>/g, '');
  }

  // 创建 APPID；宿主通过 saveOption.appKey 指定的稳定 key 优先
  private createAppKey(): void {
    if (this.appKey) {
      return;
    }
    const key = Date.now() * Math.random() * 10000;
    this.setAppKey(key.toString());
  }

  // 打开公式 / 流程图可视化编辑器
  private openVisualBuilder(type: 'formula' | 'diagram'): void {
    const section = this.textareaSelectionService.getSelection(this.textareaElement);
    let initialText = section.text || '';
    // 公式编辑器只预填公式文本，避免把 mermaid 代码块等长文本带进去
    if (type === 'formula' && (initialText.includes('```') || initialText.length > 300)) {
      initialText = '';
    }
    this.pendingVisualSelection = section;
    this.mainModalService.create({
      content: type === 'formula' ? FormulaBuilderComponent : DiagramBuilderComponent,
      modalParams: {
        theme: this.theme,
        initialText,
        ngMarkedEditorService: this.ngMarkedEditorService
      }
    });
  }

  // 预览框滚动时同步 textarea
  scrollEvent($event: any): void {
    const target = $event?.target;
    const textarea = this.textareaElement;
    if (!target || !textarea) {
      return;
    }
    this.isjsScroll = true;
    const t1 = target.scrollHeight - target.clientHeight;
    if (t1 <= 0) {
      return;
    }
    const h = target.scrollTop / t1 * (textarea.scrollHeight - textarea.clientHeight);
    textarea.scrollTop = h;
    if (this.jsScrollTime) {
      clearTimeout(this.jsScrollTime);
    }
    this.jsScrollTime = setTimeout(() => {
      this.isjsScroll = false;
    }, 100);
  }

  // 监听文本框的滚动事件
  private initTextareaEvent(): void {
    const textarea = this.textareaElement;
    if (!textarea) {
      return;
    }
    let sub: Subscription | undefined;
    const addScrollEvent = () => {
      sub = fromEvent(textarea, 'scroll').pipe(filter(() => !this.isjsScroll)).subscribe((event: any) => {
        const target = event.target;
        const t1 = target.scrollHeight - target.clientHeight;
        if (t1 <= 0) {
          return;
        }
        this.scrollH = target.scrollTop / t1;
        this.cdk.markForCheck();
      });
    };

    const removeScrollEvent = () => {
      sub?.unsubscribe();
    };

    this.subscriptions.push(
      fromEventPattern(addScrollEvent, removeScrollEvent).subscribe()
    );
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    // 未确认的会话在销毁时还原基线，避免残留临时内容与定时器
    if (this.activeAiSession?.active) {
      try {
        this.activeAiSession.restore();
      } catch (error) {
        if (!(error instanceof AiDocumentConflictError)) {
          throw error;
        }
        // 外部修改已存在，保留用户新值，不在销毁时覆盖。
      }
    }
    this.activeAiSession = undefined;
    this.aiPreviewActive = false;
    this.subscriptions.forEach((sub) => sub.unsubscribe());
    this.shortcutSubs.forEach((sub) => sub.unsubscribe());
    this.shortcutSubs = [];
    if (this.jsScrollTime) {
      clearTimeout(this.jsScrollTime);
    }
    if (this.tempTIme) {
      clearTimeout(this.tempTIme);
    }
    this.editorStorageService.destory();
  }

  writeValue(obj: any): void {
    const nextValue = obj ?? '';
    // applyPreviewValue 已同步 rootValue；Angular/FormControl 的等值回流不能再把 AI 临时值压栈。
    if (this.activeAiSession?.active && nextValue === this.rootValue) {
      return;
    }
    this.rootValue = nextValue;
    if (!this.destroyed) {
      this.editorStateManageService.pushState({ value: this.rootValue });
      this.editorStateManageService.toolEvent.emit(true);
      this.cdk.markForCheck();
    }
  }

  registerOnChange(fn: any): void {
    this.propsChange = fn;
  }

  registerOnTouched(fn: any): void {
    this.propsTouched = fn;
  }

  propsChange: (value: any) => void = (_: any) => { };
  propsTouched: (value: any) => void = (_: any) => { };

  setDisabledState(disabled: boolean): void {
    this.disabled = disabled;
    this.cdk.markForCheck();
  }
}
