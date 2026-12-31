package main

import (
	"go/ast"
	"go/token"
	"strings"
)

func countGotos(body *ast.BlockStmt) int {
	count := 0
	ast.Inspect(body, func(node ast.Node) bool {
		if _, ok := node.(*ast.FuncLit); ok {
			return false
		}
		if branch, ok := node.(*ast.BranchStmt); ok && branch.Tok == token.GOTO {
			count++
		}
		return true
	})
	return count
}

func collectRecursionMetrics(fn *ast.FuncDecl, report *FunctionReport) {
	report.RecursionDirective, report.RecursionJustified = recursionDirective(fn.Doc)
	receiver := recursionReceiver(fn)
	bindings := collectRecursionBindings(fn, receiver)
	if receiver != nil && receiverReassigned(fn.Body, bindings) {
		return
	}
	asynchronous := make(map[*ast.CallExpr]bool)
	ast.Inspect(fn.Body, func(node ast.Node) bool {
		switch n := node.(type) {
		case *ast.FuncLit:
			return false
		case *ast.GoStmt:
			asynchronous[n.Call] = true
		case *ast.CallExpr:
			if !asynchronous[n] && isSelfCall(n.Fun, fn, receiver, bindings) {
				report.RecursiveCalls++
			}
		}
		return true
	})
}

func recursionReceiver(fn *ast.FuncDecl) *ast.Ident {
	if fn.Recv == nil || len(fn.Recv.List) != 1 || len(fn.Recv.List[0].Names) != 1 {
		return nil
	}
	return fn.Recv.List[0].Names[0]
}

func receiverReassigned(body *ast.BlockStmt, bindings *recursionBindings) bool {
	reassigned := false
	ast.Inspect(body, func(node ast.Node) bool {
		reassigned = reassigned || assignsRecursionReceiver(node, bindings)
		return !reassigned
	})
	return reassigned
}

// assignsrecursionreceiver checks writes to the original receiver binding
func assignsRecursionReceiver(node ast.Node, bindings *recursionBindings) bool {
	switch n := node.(type) {
	case *ast.AssignStmt:
		for _, lhs := range n.Lhs {
			if bindings.assignsReceiver(lhs) {
				return true
			}
		}
	case *ast.RangeStmt:
		return n.Tok == token.ASSIGN && (bindings.assignsReceiver(n.Key) || bindings.assignsReceiver(n.Value))
	case *ast.IncDecStmt:
		return bindings.assignsReceiver(n.X)
	}
	return false
}

// isselfcall reports whether the callee resolves to the current declaration
func isSelfCall(expr ast.Expr, fn *ast.FuncDecl, receiver *ast.Ident, bindings *recursionBindings) bool {
	switch callee := ast.Unparen(expr).(type) {
	case *ast.IndexExpr:
		return isSelfCall(callee.X, fn, receiver, bindings)
	case *ast.IndexListExpr:
		return isSelfCall(callee.X, fn, receiver, bindings)
	case *ast.Ident:
		return fn.Recv == nil && callee.Name == fn.Name.Name && !bindings.shadowed(callee.Pos())
	case *ast.SelectorExpr:
		return callee.Sel.Name == fn.Name.Name && sameRecursionReceiver(callee.X, receiver, bindings)
	default:
		return false
	}
}

// samerecursionreceiver compares the selector base with the unshadowed receiver
func sameRecursionReceiver(expr ast.Expr, receiver *ast.Ident, bindings *recursionBindings) bool {
	base := recursionReceiverBase(expr)
	return base != nil && receiver != nil && base.Name == receiver.Name && !bindings.shadowed(base.Pos())
}

func recursionReceiverBase(expr ast.Expr) *ast.Ident {
	for {
		switch base := ast.Unparen(expr).(type) {
		case *ast.Ident:
			return base
		case *ast.StarExpr:
			expr = base.X
		case *ast.UnaryExpr:
			if base.Op != token.AND {
				return nil
			}
			expr = base.X
		default:
			return nil
		}
	}
}

// recursiondirective recognizes an inline or following justification
func recursionDirective(doc *ast.CommentGroup) (present, justified bool) {
	if doc == nil {
		return false, false
	}
	for _, comment := range doc.List {
		text := strings.TrimPrefix(comment.Text, "//")
		text = strings.TrimSuffix(strings.TrimPrefix(text, "/*"), "*/")
		for _, line := range strings.Split(text, "\n") {
			line = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "*"))
			if reason, found := recursionDirectiveLine(line); found {
				if reason {
					return true, true
				}
				present = true
			} else if present {
				return true, line != "" && !strings.HasPrefix(line, "chnq:")
			}
		}
	}
	return present, false
}

// recursiondirectiveline recognizes only the exact directive name
func recursionDirectiveLine(line string) (justified, present bool) {
	const directive = "chnq:recursion"
	suffix, found := strings.CutPrefix(line, directive)
	if !found || (suffix != "" && suffix[0] != ' ' && suffix[0] != '\t') {
		return false, false
	}
	return strings.TrimSpace(suffix) != "", true
}
