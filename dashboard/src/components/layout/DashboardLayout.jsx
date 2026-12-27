import { useState } from 'react';
import { Sidebar } from './Sidebar';
import { Menu, X, LogOut, Clock, RefreshCw } from 'lucide-react';
import { useQueryClient, useIsFetching } from '@tanstack/react-query';
import { useTheme } from '../../contexts/ThemeContext';
import { useDashboardQuery } from '../../hooks/useDashboardQuery';
import { QUERY_KEYS } from '../../constants';
import styles from '../../styles/modules/layout/DashboardLayout.module.scss';

// Ye layout sidebar, page header aur shared account actions ko wrap karta hai.
export function DashboardLayout({ children, onLogout, currentUser }) {
    const [sidebarOpen, setSidebarOpen] = useState(false);
    const { currentTheme } = useTheme();
    const queryClient = useQueryClient();
    const fetchingDashboard = useIsFetching({ queryKey: QUERY_KEYS.DASHBOARD });
    const fetchingErrors = useIsFetching({ queryKey: QUERY_KEYS.ERRORS });
    const isFetching = fetchingDashboard + fetchingErrors > 0;
    const { dataUpdatedAt } = useDashboardQuery({ notifyOnChangeProps: ['dataUpdatedAt'] });

    const lastUpdated = dataUpdatedAt
        ? new Date(dataUpdatedAt).toLocaleTimeString()
        : '--';

    // Dashboard query ko invalidate karke naya data fetch karwata hai.
    const handleRefresh = () => {
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.DASHBOARD });
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.ERRORS });
        queryClient.invalidateQueries({ queryKey: ['apm'] });
    };

    const themeClass = currentTheme === 'purple' ? styles.themePurple : styles.themeLight;

    return (
        <div className={`${styles.container} ${themeClass}`}>
            <Sidebar isOpen={sidebarOpen} onClose={() => setSidebarOpen(false)} currentUser={currentUser} />
            <div className={styles.mainContent}>
                <header className={styles.header}>
                    <div className={styles.headerContent}>
                        <button
                            className={styles.mobileMenuButton}
                            onClick={() => setSidebarOpen(!sidebarOpen)}
                            aria-label={sidebarOpen ? 'Close menu' : 'Open menu'}
                        >
                            {sidebarOpen ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
                        </button>
                        <div className={styles.pageTitle}>
                            <p>
                                <Clock aria-hidden="true" />
                                Last updated: {lastUpdated}
                            </p>
                        </div>
                        <div className={styles.accountIdentity} aria-label={`Signed in as ${currentUser?.username}, ${currentUser?.role}`}>
                            <strong>{currentUser?.username}</strong>
                            <span>{currentUser?.role?.replaceAll('_', ' ')}</span>
                        </div>
                        <div className={styles.actionButtons}>
                            <button
                                className={styles.refreshButton}
                                onClick={handleRefresh}
                                disabled={isFetching}
                                aria-label="Refresh data"
                            >
                                <RefreshCw
                                    className={isFetching ? styles.spinning : ''}
                                    aria-hidden="true"
                                />
                                <span className={styles.hiddenText}>Refresh</span>
                            </button>
                            <button
                                className={styles.logoutButton}
                                onClick={onLogout}
                                aria-label="Log out"
                            >
                                <LogOut aria-hidden="true" />
                                <span className={styles.hiddenText}>Logout</span>
                            </button>
                        </div>
                    </div>
                </header>
                <main className={styles.pageContent}>
                    {children}
                </main>
            </div>
        </div>
    );
}
