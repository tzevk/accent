'use client';

import { useEffect, useRef, useState } from 'react';
import { useEditor, EditorContent, useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import StarterKit from '@tiptap/starter-kit';
import {
	Bold,
	Italic,
	Underline,
	Strikethrough,
	List,
	ListOrdered,
	Quote,
	Heading1,
	Heading2,
	Undo,
	Redo,
} from 'lucide-react';

const TOOLBAR_BUTTONS = [
	{
		icon: Bold,
		command: (editor) => editor.chain().focus().toggleBold().run(),
		isActive: (editor) => editor.isActive('bold'),
		title: 'Bold',
	},
	{
		icon: Italic,
		command: (editor) => editor.chain().focus().toggleItalic().run(),
		isActive: (editor) => editor.isActive('italic'),
		title: 'Italic',
	},
	{
		icon: Underline,
		command: (editor) => editor.chain().focus().toggleUnderline().run(),
		isActive: (editor) => editor.isActive('underline'),
		title: 'Underline',
	},
	{
		icon: Strikethrough,
		command: (editor) => editor.chain().focus().toggleStrike().run(),
		isActive: (editor) => editor.isActive('strike'),
		title: 'Strikethrough',
	},
	{ separator: true },
	{
		icon: Heading1,
		command: (editor) =>
			editor.chain().focus().toggleHeading({ level: 1 }).run(),
		isActive: (editor) => editor.isActive('heading', { level: 1 }),
		title: 'Heading 1',
	},
	{
		icon: Heading2,
		command: (editor) =>
			editor.chain().focus().toggleHeading({ level: 2 }).run(),
		isActive: (editor) => editor.isActive('heading', { level: 2 }),
		title: 'Heading 2',
	},
	{ separator: true },
	{
		icon: List,
		command: (editor) => editor.chain().focus().toggleBulletList().run(),
		isActive: (editor) => editor.isActive('bulletList'),
		title: 'Bullet List',
	},
	{
		icon: ListOrdered,
		command: (editor) => editor.chain().focus().toggleOrderedList().run(),
		isActive: (editor) => editor.isActive('orderedList'),
		title: 'Numbered List',
	},
	{
		icon: Quote,
		command: (editor) => editor.chain().focus().toggleBlockquote().run(),
		isActive: (editor) => editor.isActive('blockquote'),
		title: 'Quote',
	},
	{ separator: true },
	{
		icon: Undo,
		command: (editor) => editor.chain().focus().undo().run(),
		isActive: () => false,
		isDisabled: (editor) => !editor.can().undo(),
		toggle: false,
		title: 'Undo',
	},
	{
		icon: Redo,
		command: (editor) => editor.chain().focus().redo().run(),
		isActive: () => false,
		isDisabled: (editor) => !editor.can().redo(),
		toggle: false,
		title: 'Redo',
	},
];

const TOOLBAR_BUTTON_INDEX = new Map(
	TOOLBAR_BUTTONS.filter((button) => !button.separator).map((button, index) => [
		button.title,
		index,
	])
);

function FormatButton({
	button,
	editor,
	size = 'h-4 w-4',
	combined = false,
	tabIndex,
	onFocus,
	active: activeProp,
	disabled: disabledProp,
}) {
	const active = activeProp ?? button.isActive(editor);
	const disabled = disabledProp ?? button.isDisabled?.(editor) ?? false;

	return (
		<button
			type="button"
			tabIndex={tabIndex}
			aria-label={button.title}
			aria-pressed={button.toggle === false ? undefined : active}
			disabled={disabled}
			onFocus={onFocus}
			onMouseDown={(event) => {
				// Preserve the selection before running a pointer command. The
				// combined toolbar runs the command from the native click so
				// keyboard activation also formats text.
				event.preventDefault();
				if (!combined) button.command(editor);
			}}
			onClick={combined ? () => button.command(editor) : undefined}
			title={button.title}
			className={`p-1.5 rounded transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
				active
					? 'bg-purple-100 text-purple-700'
					: 'text-gray-600 hover:bg-gray-200'
			}`}
		>
			<button.icon className={size} aria-hidden="true" />
		</button>
	);
}

/**
 * Combined variant toolbar. The toolbar is one tab stop; arrow keys, Home and
 * End move focus between its native buttons. This is the fallback for browsers
 * without the native toolbar keyboard behaviour.
 */
function FormattingBar({
	editor,
	label,
	className,
	size = 'h-4 w-4',
	combined = true,
}) {
	const barRef = useRef(null);
	const [focusIndex, setFocusIndex] = useState(0);
	const editorState = useEditorState({
		editor,
		selector: ({ editor: currentEditor }) => {
			const active = {};
			const disabled = {};

			for (const button of TOOLBAR_BUTTONS) {
				if (button.separator) continue;
				active[button.title] = button.isActive(currentEditor);
				disabled[button.title] = button.isDisabled?.(currentEditor) ?? false;
			}

			return { active, disabled };
		},
	});

	const handleKeyDown = (event) => {
		const buttons = Array.from(
			barRef.current?.querySelectorAll('button:not([disabled])') ?? []
		);
		if (buttons.length === 0) return;

		const current = buttons.indexOf(document.activeElement);
		let next = current;

		if (event.key === 'ArrowRight') {
			next = (current + 1) % buttons.length;
		} else if (event.key === 'ArrowLeft') {
			next = (current - 1 + buttons.length) % buttons.length;
		} else if (event.key === 'Home') {
			next = 0;
		} else if (event.key === 'End') {
			next = buttons.length - 1;
		} else {
			return;
		}

		event.preventDefault();
		setFocusIndex(next);
		buttons[next]?.focus();
	};

	return (
		<div
			ref={barRef}
			role="toolbar"
			aria-label={label}
			aria-orientation="horizontal"
			onKeyDown={handleKeyDown}
			className={className}
		>
			{TOOLBAR_BUTTONS.map((button, index) => {
				if (button.separator) {
					return <Separator key={`separator-${index}`} />;
				}

				const indexInToolbar = TOOLBAR_BUTTON_INDEX.get(button.title) ?? 0;

				return (
					<FormatButton
						key={button.title}
						button={button}
						editor={editor}
						size={size}
						combined={combined}
						tabIndex={focusIndex === indexInToolbar ? 0 : -1}
						onFocus={() => setFocusIndex(indexInToolbar)}
						active={editorState.active[button.title]}
						disabled={editorState.disabled[button.title]}
					/>
				);
			})}
		</div>
	);
}

function Separator() {
	return <div className="w-px h-5 bg-gray-300 mx-1" />;
}

export default function RichTextEditor({
	label,
	value,
	onChange,
	placeholder = 'Enter text...',
	rows = 6,
	variant = 'toolbar',
}) {
	const editor = useEditor({
		extensions: [StarterKit],
		content: value || '',
		onUpdate: ({ editor }) => {
			onChange(editor.getHTML());
		},
		editorProps: {
			attributes: {
				// Padding and the minimum height live on the editable element
				// itself, so the whole painted box is one click target.
				class:
					'rich-text-content max-w-none focus:outline-none cursor-text p-3 min-h-[150px]',
			},
		},
	});

	// Update editor content when value prop changes (for initial load)
	useEffect(() => {
		if (editor && value !== editor.getHTML()) {
			editor.commands.setContent(value || '');
		}
	}, [editor, value]);

	if (!editor) {
		return (
			<div className="border border-gray-300 rounded-lg p-3 bg-gray-50">
				<div className="h-32 flex items-center justify-center text-gray-400 text-sm">
					Loading editor...
				</div>
			</div>
		);
	}

	const renderButtons = (editor, iconSize) =>
		TOOLBAR_BUTTONS.map((button, index) =>
			button.separator ? (
				<Separator key={`sep-${index}`} />
			) : (
				<FormatButton
					key={button.title}
					button={button}
					editor={editor}
					size={iconSize}
				/>
			)
		);

	return (
		<div>
			{label && (
				<label className="block text-sm font-medium text-gray-700 mb-2">
					{label}
				</label>
			)}
			<div className="border border-gray-300 rounded-lg overflow-hidden bg-white">
				{/* Floating selection menu (Microsoft Word style) */}
				{variant === 'bubble' && (
					<BubbleMenu
						editor={editor}
						updateDelay={100}
						options={{
							placement: 'top',
							offset: 8,
							flip: true,
							shift: { padding: { left: 300, top: 8, right: 8, bottom: 8 } },
						}}
						className="flex items-center gap-0.5 rounded-lg border border-gray-200 bg-white p-1 shadow-lg"
					>
						{renderButtons(editor, 'h-4 w-4')}
					</BubbleMenu>
				)}

				{/* Combined: persistent toolbar plus a selection-only menu. */}
				{variant === 'combined' && (
					<BubbleMenu
						editor={editor}
						updateDelay={100}
						shouldShow={({ editor: currentEditor, from, to }) =>
							currentEditor.isEditable && from !== to
						}
						options={{
							placement: 'top',
							offset: 8,
							flip: true,
							shift: true,
						}}
					>
						<FormattingBar
							editor={editor}
							label="Format selected text"
							className="flex max-w-[calc(100vw-1rem)] flex-wrap items-center gap-0.5 rounded-lg border border-gray-200 bg-white p-1 shadow-lg"
						/>
					</BubbleMenu>
				)}
				{variant === 'combined' && (
					<FormattingBar
						editor={editor}
						label="Formatting"
						className="flex flex-wrap items-center gap-1 px-3 py-2 bg-gray-50 border-b border-gray-200"
					/>
				)}

				{/* Static toolbar (default) */}
				{variant === 'toolbar' && (
					<div className="flex flex-wrap items-center gap-1 px-3 py-2 bg-gray-50 border-b border-gray-200">
						{renderButtons(editor, 'h-4 w-4')}
					</div>
				)}

				{/* Editor Content */}
				<div>
					<EditorContent editor={editor} placeholder={placeholder} />
				</div>
			</div>
		</div>
	);
}
